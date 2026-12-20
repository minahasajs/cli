import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CliError } from './cli-error.js';
import type { SourceSnapshot } from './dev-source-snapshot.js';
import { moduleFormat } from './module-format.js';
import { getSelfPackageInfo } from './package-info.js';
import {
  inspectProjectCore,
  loadProjectCore,
  type ProjectCore,
  type ProjectCoreRuntime,
} from './project-core.js';
import { findCompiler } from './typescript-compiler.js';

export interface ProjectRuntime {
  core: ProjectCore;
  api: ProjectCoreRuntime;
}

export function loadCoreApi(core: ProjectCore): Promise<ProjectCoreRuntime> {
  return loadProjectCore(core, getSelfPackageInfo()?.supportedCliApiVersions ?? []);
}

export function inspectRuntimeCore(entry: string, snapshot?: SourceSnapshot): ProjectCore {
  const path = resolve(entry);
  // NodeNext can emit require() even when the TypeScript source uses import.
  const captured = snapshot?.files[pathToFileURL(path).href];
  const usePackageScope =
    !captured && path.endsWith('.ts') && existsSync('tsconfig.json') && findCompiler(process.cwd());
  const format =
    captured?.format ?? moduleFormat(path, usePackageScope ? '' : readFileSync(path, 'utf8'));
  return inspectProjectCore(path, format === 'module' ? 'import' : 'require');
}

export async function loadRuntime(
  entry: string,
  snapshot?: SourceSnapshot,
  expected?: ProjectCore,
): Promise<ProjectRuntime> {
  const core = inspectRuntimeCore(entry, snapshot);
  if (
    expected &&
    (core.entryUrl !== expected.entryUrl ||
      core.mode !== expected.mode ||
      core.version !== expected.version ||
      core.apiVersion !== expected.apiVersion)
  ) {
    throw new CliError('The worker resolved a different project core. Restart the CLI.');
  }
  return { core, api: await loadCoreApi(core) };
}
