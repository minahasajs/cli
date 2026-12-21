import { hash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize } from 'node:path';
import semver from 'semver';
import type { CliInstallation } from './cli-installation.js';
import { isRecord } from './json.js';
import { resolveNpmUpdateRegistry, UPDATE_LOOKUP_TIMEOUT_MS } from './npm-update-registry.js';
import type { RegistrySource, UpdateRegistry } from './npm-update-registry.js';
import { getSelfPackageInfo, isSupportedCliApiVersions } from './package-info.js';

const latestTtl = 60 * 60 * 1000;
const declineTtl = 24 * latestTtl;

export interface LatestRelease {
  version: string;
  nodeEngine: string;
  supportedCliApiVersions: readonly number[];
}

interface CacheOptions {
  cacheDirectory?: string;
  now?: () => number;
}

interface CheckOptions extends CacheOptions {
  installation: CliInstallation;
  currentVersion?: string;
  registry?: UpdateRegistry;
  cwd?: string;
}

export type CliUpdateCheck =
  | { status: 'unavailable'; reason: 'invalid-current' | 'registry' }
  | { status: 'current'; currentVersion: string }
  | {
      status: 'update';
      currentVersion: string;
      latest: LatestRelease;
      declined: boolean;
      registry: RegistrySource;
    };

function userCacheDirectory(): string {
  const home = homedir();
  const fallback =
    process.platform === 'win32'
      ? join(home, 'AppData', 'Local')
      : process.platform === 'darwin'
        ? join(home, 'Library', 'Caches')
        : join(home, '.cache');
  const configured =
    process.platform === 'win32' ? process.env['LOCALAPPDATA'] : process.env['XDG_CACHE_HOME'];
  return join(configured && isAbsolute(configured) ? configured : fallback, 'minahasa', 'cli');
}

export function validVersion(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\d/.test(value) &&
    value.trim() === value &&
    !!semver.valid(value)
  );
}

function release(value: unknown): LatestRelease | undefined {
  if (!isRecord(value)) return undefined;
  const { version, nodeEngine, supportedCliApiVersions } = value;
  if (
    !validVersion(version) ||
    typeof nodeEngine !== 'string' ||
    !nodeEngine.trim() ||
    !semver.validRange(nodeEngine) ||
    !isSupportedCliApiVersions(supportedCliApiVersions)
  )
    return undefined;
  return { version, nodeEngine, supportedCliApiVersions };
}

export function registryRelease(value: unknown): LatestRelease | undefined {
  if (!isRecord(value) || value['name'] !== '@minahasa.js/cli') return undefined;
  const { engines, minahasa } = value;
  return release({
    version: value['version'],
    nodeEngine: isRecord(engines) ? engines['node'] : undefined,
    supportedCliApiVersions: isRecord(minahasa) ? minahasa['supportedCliApiVersions'] : undefined,
  });
}

function latestKey(registry: string): string {
  const url = new URL(registry);
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Invalid npm registry URL.');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return `latest-${hash('sha256', url.href)}.json`;
}

function declineKey(installation: CliInstallation, version: string): string | undefined {
  if (installation.kind !== 'global' || !isAbsolute(installation.root)) return undefined;
  const path = normalize(installation.root);
  const root = process.platform === 'win32' ? path.toLowerCase() : path;
  // Build metadata does not change SemVer precedence or the offer being declined.
  return `declined-${hash('sha256', JSON.stringify([root, semver.valid(version)]))}.json`;
}

function fresh(timestamp: unknown, now: number, ttl: number): boolean {
  return (
    typeof timestamp === 'number' &&
    Number.isSafeInteger(timestamp) &&
    timestamp >= 0 &&
    timestamp <= now &&
    now - timestamp < ttl
  );
}

async function readCache(
  directory: string,
  key: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(join(directory, key), 'utf8'));
    if (isRecord(value)) return value;
  } catch {
    // A missing, unreadable, or malformed record is a cache miss.
  }
  return undefined;
}

async function writeCache(directory: string, key: string, value: object): Promise<boolean> {
  const temporary = join(directory, `${key}.${randomUUID()}.tmp`);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(temporary, join(directory, key));
    return true;
  } catch {
    return false;
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** Compare this executable with the active registry's latest tag. No output or installs. */
export async function checkCliUpdate({
  installation,
  currentVersion = getSelfPackageInfo()?.version,
  cacheDirectory = userCacheDirectory(),
  now = Date.now,
  registry,
  cwd,
}: CheckOptions): Promise<CliUpdateCheck> {
  if (!validVersion(currentVersion)) return { status: 'unavailable', reason: 'invalid-current' };

  let latest: LatestRelease | undefined;
  try {
    const signal = AbortSignal.timeout(UPDATE_LOOKUP_TIMEOUT_MS);
    registry ??= await resolveNpmUpdateRegistry(signal, cwd, installation.kind === 'global');
    const key = latestKey(registry.url);
    const cached = await readCache(cacheDirectory, key);
    if (fresh(cached?.['checkedAt'], now(), latestTtl)) latest = release(cached?.['latest']);
    if (!latest) {
      latest = registryRelease(await registry.latest(signal));
      signal.throwIfAborted();
      if (latest) await writeCache(cacheDirectory, key, { checkedAt: now(), latest });
    }
  } catch {
    return { status: 'unavailable', reason: 'registry' };
  }
  if (!latest) return { status: 'unavailable', reason: 'registry' };
  if (!semver.gt(latest.version, currentVersion)) return { status: 'current', currentVersion };

  const key = declineKey(installation, latest.version);
  const declined = key ? await readCache(cacheDirectory, key) : undefined;
  return {
    status: 'update',
    registry: { url: registry.url, defaultUrl: registry.defaultUrl },
    currentVersion,
    latest,
    declined: fresh(declined?.['declinedAt'], now(), declineTtl),
  };
}

/** Call after an explicit No for a verified global installation. */
export async function rememberDeclinedUpdate(
  installation: CliInstallation,
  version: string,
  { cacheDirectory = userCacheDirectory(), now = Date.now }: CacheOptions = {},
): Promise<boolean> {
  if (!validVersion(version)) return false;
  const key = declineKey(installation, version);
  return key ? writeCache(cacheDirectory, key, { declinedAt: now() }) : false;
}
