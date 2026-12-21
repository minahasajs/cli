import { execFile, spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { onInterrupt } from './cli-restart.js';
import { validVersion } from './cli-update-cache.js';
import { globalRegistryEnv } from './npm-update-registry.js';
import type { RegistrySource } from './npm-update-registry.js';

const windows = process.platform === 'win32';
const system = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');

type InstallResult = 'installed' | 'failed' | 'timeout' | NodeJS.Signals;

export function installCliVersion(
  prefix: string,
  version: string,
  registry: RegistrySource,
): Promise<InstallResult> {
  // Only a literal SemVer may enter npm.cmd. Keep paths and project arguments out of cmd.exe.
  if (!validVersion(version) || !/^[0-9A-Za-z.+-]+$/.test(version))
    return Promise.resolve('failed');
  const env = globalRegistryEnv(registry);
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'npm_config_prefix') delete env[key];
  }
  env['npm_config_prefix'] = prefix;
  if (windows) env['NoDefaultCurrentDirectoryInExePath'] = '1';

  const args = [
    'install',
    '--global',
    '@minahasa.js/cli@' + version,
    '--no-audit',
    '--no-fund',
    '--update-notifier=false',
    '--fetch-retries=0',
  ];
  return new Promise<InstallResult>((resolve) => {
    const child = spawn(
      windows ? join(system, 'cmd.exe') : 'npm',
      windows ? ['/d', '/c', 'npm.cmd', ...args] : args,
      {
        cwd: dirname(process.execPath),
        env,
        stdio: 'ignore',
        windowsHide: true,
        detached: !windows,
      },
    );
    let stopped: InstallResult | undefined;
    function stop(reason: InstallResult) {
      if (stopped || !child.pid) return;
      stopped = reason;
      if (windows) {
        execFile(
          join(system, 'taskkill.exe'),
          ['/pid', String(child.pid), '/t', '/f'],
          { windowsHide: true, timeout: 2_000 },
          (error) => {
            if (error) child.kill();
          },
        );
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill();
        }
      }
    }
    const cleanup = onInterrupt(stop);
    // Installation includes downloads and lifecycle scripts, unlike the 5s metadata lookup.
    const timer = setTimeout(() => stop('timeout'), 120_000);
    child.once('error', () => {
      stopped ??= 'failed';
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      cleanup();
      resolve(stopped ?? (code === 0 ? 'installed' : 'failed'));
    });
  }).catch(() => 'failed' as const);
}
