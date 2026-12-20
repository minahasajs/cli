import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isRecord } from './json.js';
import { getSelfPackageDirectory, getSelfPackageInfo } from './package-info.js';

const cliPackage = '@minahasa.js/cli';
const windows = process.platform === 'win32';

export type CliInstallation =
  | { kind: 'global'; root: string }
  | { kind: 'local'; directory: string; saveFlag?: string }
  | { kind: 'unknown' };

function npmGlobalRoot(): string | undefined {
  try {
    const root = execFileSync(
      windows ? 'cmd.exe' : 'npm',
      windows ? ['/d', '/c', 'npm.cmd root --global'] : ['root', '--global'],
      {
        cwd: dirname(process.execPath),
        env: windows ? { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' } : process.env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5_000,
        windowsHide: true,
      },
    ).trim();
    if (isAbsolute(root) && !/[\r\n]/.test(root)) return root;
  } catch {
    // npm may be unavailable even when the CLI works.
  }
  return undefined;
}

function sameFile(first: string, second: string): boolean {
  try {
    return relative(realpathSync.native(first), realpathSync.native(second)) === '';
  } catch {
    return false;
  }
}

function readManifest(directory: string): Record<string, unknown> | undefined {
  try {
    const json: unknown = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    if (isRecord(json)) return json;
  } catch {
    // A missing or unreadable manifest cannot establish ownership.
  }
  return undefined;
}

export function inspectCliInstallation(cwd = process.cwd()): CliInstallation {
  const invoked = process.argv[1];
  const packageDirectory = getSelfPackageDirectory();
  if (!invoked || !packageDirectory || getSelfPackageInfo()?.name !== cliPackage)
    return { kind: 'unknown' };

  const bin = readManifest(packageDirectory)?.['bin'];
  const entry = isRecord(bin) ? bin['minahasa'] : undefined;
  if (typeof entry !== 'string' || !sameFile(invoked, join(packageDirectory, entry)))
    return { kind: 'unknown' };

  const matchesInstallation = (root: string, shim: string) => {
    const directory = join(root, cliPackage);
    return (
      (relative(invoked, join(directory, entry)) === '' || relative(invoked, shim) === '') &&
      sameFile(directory, packageDirectory)
    );
  };
  const root = npmGlobalRoot();
  if (root) {
    const binDirectory = windows ? dirname(root) : join(dirname(dirname(root)), 'bin');
    if (matchesInstallation(root, join(binDirectory, 'minahasa'))) return { kind: 'global', root };
  }

  let declaration: { directory: string; saveFlag: string } | undefined;
  for (let directory = resolve(cwd); ; directory = dirname(directory)) {
    const manifest = readManifest(directory);
    if (manifest && !declaration) {
      for (const [key, saveFlag] of [
        ['optionalDependencies', '--save-optional'],
        ['dependencies', '--save-prod'],
        ['devDependencies', '--save-dev'],
        ['peerDependencies', '--save-peer'],
      ] as const) {
        const dependencies = manifest[key];
        if (isRecord(dependencies) && typeof dependencies[cliPackage] === 'string') {
          declaration = { directory, saveFlag };
          break;
        }
      }
    }
    const modules = join(directory, 'node_modules');
    if (manifest && matchesInstallation(modules, join(modules, '.bin', 'minahasa'))) {
      return { kind: 'local', ...(declaration ?? { directory }) };
    }
    if (directory === dirname(directory)) return { kind: 'unknown' };
  }
}
