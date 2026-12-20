import cluster from 'node:cluster';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { inspectCliInstallation, inspectGlobalBin } from './cli-installation.js';
import { checkCliUpdate, rememberDeclinedUpdate } from './cli-update-cache.js';
import { executeCliUpdate, supportsCliUpdate } from './cli-update.js';
import { cli } from './cli.utils.js';
import { getSelfPackageInfo } from './package-info.js';
import { ProjectCoreError } from './project-core.js';
import {
  devEntries,
  generationEntries,
  getBuildEntry,
  inspectDiagnosticCore,
  inspectRuntimeCore,
} from './project-runtime.js';

function inspectCommandCore(command?: string) {
  try {
    if (command === 'info' || command === undefined) return inspectDiagnosticCore();
    const entry =
      command === 'build'
        ? getBuildEntry()
        : (command === 'dev' ? devEntries : generationEntries).find((file) => existsSync(file));
    return entry && existsSync(entry) ? inspectRuntimeCore(entry) : undefined;
  } catch (error) {
    // The action owns runtime validation and its normal diagnostics.
    return error instanceof ProjectCoreError ? error.coreMetadata : undefined;
  }
}

function confirmUpdate(): Promise<'yes' | 'no' | 'continue' | 'cancel'> {
  return new Promise((resolve) => {
    const input = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    input.once('close', () => resolve('cancel'));
    input.once('SIGINT', () => input.close());
    input.on('line', (line) => {
      const answer = line.trim().toLowerCase();
      if (answer === 'yes' || answer === 'y') resolve('yes');
      else if (answer === 'no' || answer === 'n') resolve('no');
      else if (answer === '') resolve('continue');
      else {
        input.prompt();
        return;
      }
      input.close();
    });
    input.setPrompt('Install the global CLI update? [y/N] ');
    input.prompt();
  });
}

/** Return an exit status only when the original invocation must not dispatch. */
export async function checkStartupUpdate(command?: string): Promise<number | undefined> {
  if (
    command === 'start' ||
    cluster.isWorker ||
    process.env['NODE_ENV'] === 'production' ||
    process.env['MINAHASA_PRODUCTION'] === 'true' ||
    process.env['MINAHASA_CLI_NO_UPDATE_CHECK'] === '1' ||
    !cli.isInteractive()
  )
    return;

  const installation = inspectCliInstallation();
  const core = inspectCommandCore(command);
  const api = core?.apiVersion;
  const supported = getSelfPackageInfo()?.supportedCliApiVersions ?? [];
  const unsupported = api !== undefined && !supported.includes(api);
  const update = await checkCliUpdate({ installation });
  if (core && api === undefined) return;
  if (update.status !== 'update' || !supportsCliUpdate(update.latest, api)) {
    if (unsupported)
      console.error(
        `This CLI does not support project core API ${api}. Run npm view @minahasa.js/cli versions to find a compatible release.`,
      );
    return;
  }

  const { latest, currentVersion } = update;
  const spec = `@minahasa.js/cli@${latest.version}`;
  const available = `Minahasa CLI update available: ${currentVersion} → ${latest.version}.`;
  if (installation.kind === 'local') {
    const save = installation.saveFlag ? ` ${installation.saveFlag}` : '';
    console.error(
      `${available} Update from "${installation.directory}": npm install${save} ${spec}`,
    );
    return;
  }
  const manual = `Run npm install --global ${spec}.`;
  if (update.declined) {
    if (unsupported) console.error(`This CLI does not support project core API ${api}. ${manual}`);
    return;
  }
  if (installation.kind !== 'global' || !inspectGlobalBin(installation.root)) {
    console.error(`${available} Verify how this CLI was installed before updating ${spec}.`);
    return;
  }

  console.error(available);
  console.error('Changelog: https://github.com/minahasajs/cli/blob/main/CHANGELOG.md');
  const decision = await confirmUpdate();
  if (decision === 'cancel') return 130;
  if (decision === 'no') await rememberDeclinedUpdate(installation, latest.version);
  if (decision !== 'yes') {
    if (unsupported) console.error(`This CLI does not support project core API ${api}. ${manual}`);
    return;
  }

  const result = await executeCliUpdate({
    installation,
    update,
    decision,
    ...(api === undefined ? {} : { requiredApiVersion: api }),
    diagnostic: command === 'info' || command === undefined,
  });
  if ('warning' in result && result.warning) console.error(result.warning);
  return result.status === 'continue' ? undefined : result.exitCode;
}
