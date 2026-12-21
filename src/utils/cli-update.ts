import { hash } from 'node:crypto';
import { closeSync, openSync, readdirSync, readFileSync, readlinkSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import semver from 'semver';
import { inspectGlobalBin } from './cli-installation.js';
import type { CliInstallation } from './cli-installation.js';
import { restartCli, signalExitCode } from './cli-restart.js';
import { registryRelease, validVersion } from './cli-update-cache.js';
import type { CliUpdateCheck, LatestRelease } from './cli-update-cache.js';
import { installCliVersion } from './npm-cli-install.js';
import { resolveNpmUpdateRegistry, UPDATE_LOOKUP_TIMEOUT_MS } from './npm-update-registry.js';
import { isSupportedCliApiVersions } from './package-info.js';

interface UpdateRequest {
  installation: CliInstallation;
  update: Extract<CliUpdateCheck, { status: 'update' }>;
  decision: 'yes' | 'no' | 'cancel';
  requiredApiVersion?: number;
  diagnostic?: boolean;
}

export type UpdateResult =
  | { status: 'continue'; warning?: string }
  | { status: 'stop'; exitCode: number; warning?: string }
  | { status: 'restarted'; exitCode: number };

export function supportsCliUpdate(release: LatestRelease, api?: number): boolean {
  return (
    validVersion(release.version) &&
    typeof release.nodeEngine === 'string' &&
    !!release.nodeEngine.trim() &&
    semver.satisfies(process.versions.node, release.nodeEngine) &&
    isSupportedCliApiVersions(release.supportedCliApiVersions) &&
    (api === undefined || release.supportedCliApiVersions.includes(api))
  );
}

function inspect(root: string) {
  const bin = inspectGlobalBin(root);
  const release = registryRelease(bin?.manifest);
  if (!bin || !release) return;
  try {
    const bytes = readFileSync(bin.entry);
    if (!/^#!\/usr\/bin\/env node\r?\n/.test(bytes.subarray(0, 32).toString())) return;
    return { directory: bin.directory, entry: bin.entry, release, digest: hash('sha256', bytes) };
  } catch {
    return;
  }
}

// A failed npm operation can leave the old manifest and bin but remove runtime modules.
// Compare package contents only on explicit approval and on the failure path.
function packageSnapshot(directory: string): string | undefined {
  try {
    const files = readdirSync(directory, { recursive: true, withFileTypes: true });
    const contents: string[] = [];
    for (const file of files) {
      if (file.isDirectory()) continue;
      const path = join(file.parentPath, file.name);
      if (file.isSymbolicLink()) contents.push(JSON.stringify([path, 'link', readlinkSync(path)]));
      else if (file.isFile())
        contents.push(JSON.stringify([path, hash('sha256', readFileSync(path))]));
      else return;
    }
    return hash('sha256', contents.sort().join('\n'));
  } catch {
    return;
  }
}

function stop(warning: string): UpdateResult {
  return { status: 'stop', exitCode: 1, warning };
}

/** Run only before command dispatch. The caller owns prompts and decline caching. */
export async function executeCliUpdate(request: UpdateRequest): Promise<UpdateResult> {
  const { installation, update, decision, requiredApiVersion: api } = request;
  if (decision === 'cancel') return { status: 'stop', exitCode: 130 };
  if (installation.kind !== 'global') return { status: 'continue' };

  const { root } = installation;
  const { latest, currentVersion } = update;
  const before = inspect(root);
  const invalid =
    'Cannot verify the active global CLI. Check npm root -g and the minahasa executable on PATH.';
  if (!before || before.release.version !== currentVersion) return stop(invalid);

  const eligible = supportsCliUpdate(latest, api) && semver.gt(latest.version, currentVersion);
  const fallbackApi = request.diagnostic ? undefined : api;
  const fallback = (warning?: string): UpdateResult => {
    if (!supportsCliUpdate(before.release, fallbackApi)) {
      const advice = eligible
        ? `Run npm install -g @minahasa.js/cli@${latest.version}.`
        : 'Use npm view @minahasa.js/cli versions to find a compatible release.';
      return stop(`The installed CLI is incompatible with this Node.js or core API. ${advice}`);
    }
    return warning ? { status: 'continue', warning } : { status: 'continue' };
  };
  if (decision !== 'yes') return fallback();
  if (!eligible) {
    return fallback('The requested CLI update is incompatible or no longer newer.');
  }

  const repair = `Check npm root -g and PATH, then run npm install -g @minahasa.js/cli@${latest.version}.`;
  const lock = join(root, '.minahasa-cli-update.lock');
  let fd: number;
  try {
    fd = openSync(lock, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return stop(
        `Another CLI update may be running. Retry later. Remove ${lock} only if no update is active.`,
      );
    }
    return fallback(`Cannot lock the global CLI. Check npm permissions. ${repair}`);
  }

  let entry: string;
  try {
    const registry = await resolveNpmUpdateRegistry(
      AbortSignal.timeout(UPDATE_LOOKUP_TIMEOUT_MS),
      process.cwd(),
      true,
    ).catch(() => undefined);
    const active = inspect(root);
    if (!active || active.release.version !== currentVersion || active.digest !== before.digest)
      return stop(invalid);
    if (
      !registry ||
      registry.url !== update.registry?.url ||
      registry.defaultUrl !== update.registry.defaultUrl
    ) {
      const warning =
        'CLI update skipped. The global npm registry changed or could not be verified. Check npm registry and offline settings, then retry the command.';
      return supportsCliUpdate(active.release, fallbackApi)
        ? { status: 'continue', warning }
        : stop(warning);
    }
    const snapshot = packageSnapshot(active.directory);
    if (!snapshot) return stop(`Cannot verify the installed CLI files. ${repair}`);
    const prefix = process.platform === 'win32' ? dirname(root) : dirname(dirname(root));
    const outcome = await installCliVersion(prefix, latest.version, update.registry);
    if (outcome !== 'installed' && outcome !== 'failed' && outcome !== 'timeout') {
      return {
        status: 'stop',
        exitCode: signalExitCode(outcome),
        warning: `CLI update interrupted. ${repair}`,
      };
    }

    const after = inspect(root);
    if (
      outcome !== 'installed' ||
      !after ||
      after.release.version !== latest.version ||
      !supportsCliUpdate(after.release, api)
    ) {
      const reason =
        outcome === 'timeout'
          ? 'CLI update timed out.'
          : outcome === 'failed'
            ? 'CLI update failed.'
            : 'Cannot verify the updated CLI.';
      const warning = `${reason} ${repair}`;
      if (
        after &&
        after.release.version === currentVersion &&
        supportsCliUpdate(after.release, fallbackApi) &&
        packageSnapshot(after.directory) === snapshot
      )
        return fallback(warning);
      return stop(warning);
    }
    entry = after.entry;
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }

  try {
    return { status: 'restarted', exitCode: await restartCli(entry) };
  } catch {
    return stop(`Could not launch the updated CLI. ${repair}`);
  }
}
