import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { MinahasaError } from 'minahasa';
import { getSelfPackageDirectory } from './package-info.js';

function includesWorkspacePackage(root: string, consumer: string): boolean {
  let workspaces: unknown;

  try {
    const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      name?: unknown;
      workspaces?: unknown;
    } | null;

    if (manifest?.name === '@minahasa.js/cli' || manifest?.name === 'minahasa') return false;

    workspaces = manifest?.workspaces;
  } catch {
    return false;
  }

  if (workspaces && typeof workspaces === 'object' && 'packages' in workspaces) {
    workspaces = workspaces.packages;
  }

  if (!Array.isArray(workspaces)) return false;

  const relative = path.relative(root, consumer).split(path.sep).join('/');
  let included = false;

  for (const workspace of workspaces) {
    if (typeof workspace !== 'string') continue;

    const excluded = workspace.startsWith('!');
    const pattern = path.posix
      .normalize(excluded ? workspace.slice(1) : workspace)
      .replace(/\/$/, '');

    if (path.posix.matchesGlob(relative, pattern)) included = !excluded;
  }

  return included;
}

function findTypeScriptManifest(cwd: string): string | undefined {
  const cliDirectory = getSelfPackageDirectory();
  const cliRoot = cliDirectory && realpathSync.native(cliDirectory);
  let directory = realpathSync.native(cwd);
  let consumer: string | undefined;

  while (true) {
    if (!consumer && existsSync(path.join(directory, 'package.json'))) consumer = directory;
    if (consumer && directory !== cliRoot) {
      const manifest = path.join(directory, 'node_modules', 'typescript', 'package.json');

      if (
        existsSync(manifest) &&
        (directory === consumer || includesWorkspacePackage(directory, consumer))
      ) {
        return manifest;
      }
    }

    const parent = path.dirname(directory);

    if (parent === directory) return undefined;

    directory = parent;
  }
}

export function resolveCompiler(cwd: string): string {
  const binary = findCompiler(cwd);
  if (!binary)
    throw new MinahasaError(
      'TypeScript is not installed in this project. Run npm i -D typescript and try again.',
    );
  return binary;
}

export function findCompiler(cwd: string): string | undefined {
  const manifest = findTypeScriptManifest(cwd);
  if (!manifest) return undefined;

  const invalidInstallation =
    'The TypeScript installation is incomplete or invalid. Reinstall it with npm i -D typescript.';
  let entry: unknown;

  try {
    const metadata = JSON.parse(readFileSync(manifest, 'utf8')) as {
      bin?: { tsc?: unknown };
    } | null;

    entry = metadata?.bin?.tsc;
  } catch (error) {
    throw new MinahasaError(invalidInstallation, { cause: error });
  }

  if (typeof entry !== 'string' || entry.length === 0) throw new MinahasaError(invalidInstallation);

  const binary = path.resolve(path.dirname(manifest), entry);

  if (!statSync(binary, { throwIfNoEntry: false })?.isFile())
    throw new MinahasaError(invalidInstallation);

  return binary;
}
