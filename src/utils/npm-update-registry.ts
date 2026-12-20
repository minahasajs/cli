import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isRecord } from './json.js';

export const UPDATE_LOOKUP_TIMEOUT_MS = 5_000;
// Leave time for npm startup and shutdown within the overall lookup deadline.
const npmFetchTimeout = 4_000;

export interface UpdateRegistry {
  url: string;
  latest(signal: AbortSignal): Promise<unknown>;
}

export async function resolveNpmUpdateRegistry(
  signal: AbortSignal,
  cwd = process.cwd(),
): Promise<UpdateRegistry> {
  const windows = process.platform === 'win32';
  const systemDirectory = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');

  async function npm(args: string[], signal: AbortSignal, cache?: string): Promise<string> {
    signal.throwIfAborted();
    const env = { ...process.env };
    if (cache) {
      for (const key of Object.keys(env)) {
        if (key.toLowerCase() === 'npm_config_cache') delete env[key];
      }
      env['npm_config_cache'] = cache;
    }
    if (windows) env['NoDefaultCurrentDirectoryInExePath'] = '1';
    const npmArgs = [
      ...args,
      '--workspaces=false',
      '--update-notifier=false',
      '--logs-max=0',
      '--loglevel=silent',
    ];
    return new Promise((resolve, reject) => {
      // Only fixed arguments enter cmd.exe. cwd and the scratch path are process options.
      const child = execFile(
        windows ? join(systemDirectory, 'cmd.exe') : 'npm',
        windows ? ['/d', '/c', 'npm.cmd', ...npmArgs] : npmArgs,
        { cwd, env, encoding: 'utf8', maxBuffer: 256 * 1024, windowsHide: true },
        (error, stdout) => {
          signal.removeEventListener('abort', stop);
          if (signal.aborted) reject(signal.reason);
          else if (error) reject(error);
          else resolve(stdout);
        },
      );
      function stop() {
        if (windows && child.pid) {
          execFile(
            join(systemDirectory, 'taskkill.exe'),
            ['/pid', String(child.pid), '/t', '/f'],
            { windowsHide: true, timeout: 1_000 },
            (error) => {
              if (error) child.kill();
            },
          );
        } else {
          child.kill('SIGKILL');
        }
      }
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
    });
  }

  const raw = await npm(['config', 'get', '@minahasa.js:registry', 'registry', 'offline'], signal);
  const values = Object.fromEntries(
    raw
      .trim()
      .split(/\r?\n/)
      .map((line) => {
        const separator = line.indexOf('=');
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );
  const scoped = values['@minahasa.js:registry'];
  const url = scoped && scoped !== 'undefined' && scoped !== 'null' ? scoped : values['registry'];
  if (!url) throw new Error('npm did not report a registry.');
  return {
    url,
    async latest(signal) {
      if (values['offline'] === 'true') throw new Error('npm is offline.');
      // npm can serve stale metadata after a network failure, even with prefer-online.
      const scratch = await mkdtemp(join(tmpdir(), 'minahasa-npm-view-'));
      try {
        const raw = await npm(
          [
            'view',
            '@minahasa.js/cli@latest',
            'name',
            'version',
            'engines',
            'minahasa',
            'dist-tags.latest',
            '--json',
            '--prefer-online',
            '--prefer-offline=false',
            '--fetch-retries=0',
            `--fetch-timeout=${npmFetchTimeout}`,
          ],
          signal,
          scratch,
        );
        const parsed: unknown = JSON.parse(raw);
        const row = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
        // npm versions differ in how they wrap one projected manifest in JSON.
        if (!isRecord(row) || row['dist-tags.latest'] !== row['version']) {
          throw new Error('npm did not return one manifest for the latest tag.');
        }
        return row;
      } finally {
        await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}
