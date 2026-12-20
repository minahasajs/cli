import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isRecord } from './json.js';
import { CliError } from './cli-error.js';
import { getSelfPackageDirectory } from './package-info.js';

export type CoreResolutionMode = 'import' | 'require';

interface CoreMetadata {
  readonly version: string;
  readonly apiVersion: number | undefined;
}

export interface ProjectCore extends CoreMetadata {
  readonly manifestPath: string;
  readonly mode: CoreResolutionMode;
  readonly entryUrl: string;
}

type ProjectCoreErrorCode =
  | 'CORE_NOT_FOUND'
  | 'INVALID_CORE_MANIFEST'
  | 'MISSING_CORE_API'
  | 'UNSUPPORTED_CORE_API'
  | 'INVALID_CLI_API_SUPPORT'
  | 'INVALID_CORE_ENTRY'
  | 'CORE_LOAD_FAILED'
  | 'MISSING_CORE_EXPORT';

export class ProjectCoreError extends CliError {
  readonly coreMetadata: CoreMetadata | undefined;

  constructor(
    readonly code: ProjectCoreErrorCode,
    message: string,
    options?: ErrorOptions & { coreMetadata?: CoreMetadata },
  ) {
    super(message, options);
    this.name = 'ProjectCoreError';
    this.coreMetadata = options?.coreMetadata;
  }
}

const packageName = 'minahasa';
const legacyVersion = '0.0.14';
const packageVersion =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function isApiVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function readCoreManifest(manifestPath: string): CoreMetadata {
  const invalidManifest = `Invalid ${packageName} manifest at "${manifestPath}".`;
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (cause) {
    throw new ProjectCoreError('INVALID_CORE_MANIFEST', invalidManifest, { cause });
  }

  if (!isRecord(manifest) || manifest['name'] !== packageName) {
    throw new ProjectCoreError('INVALID_CORE_MANIFEST', invalidManifest);
  }
  const version = manifest['version'];
  const match = typeof version === 'string' ? packageVersion.exec(version) : null;
  if (
    typeof version !== 'string' ||
    !match ||
    match[0] !== version ||
    match[1]?.split('.').some((identifier) => /^0\d+$/.test(identifier))
  ) {
    throw new ProjectCoreError('INVALID_CORE_MANIFEST', `${invalidManifest} Invalid version.`);
  }

  const metadata = manifest[packageName];
  if (metadata === undefined || (isRecord(metadata) && !Object.hasOwn(metadata, 'cliApiVersion'))) {
    return { version, apiVersion: version === legacyVersion ? 1 : undefined };
  }
  const apiVersion = isRecord(metadata) ? metadata['cliApiVersion'] : undefined;
  if (!isApiVersion(apiVersion)) {
    throw new ProjectCoreError(
      'INVALID_CORE_MANIFEST',
      `${invalidManifest} Invalid cliApiVersion.`,
      { coreMetadata: { version, apiVersion: undefined } },
    );
  }
  return { version, apiVersion };
}

function findProjectPackageDirectories(entryFile: string): string[] {
  const cliDirectory = getSelfPackageDirectory();
  const privateCore = cliDirectory && join(cliDirectory, 'node_modules', packageName);
  const roots: string[] = [];

  // Accept regular and hoisted dependencies from the importer, excluding
  // the CLI's private installation and CommonJS global search paths.
  for (let directory = dirname(entryFile); ; directory = dirname(directory)) {
    const candidate = join(directory, 'node_modules', packageName);
    if (basename(directory) !== 'node_modules' && existsSync(candidate)) {
      if (!privateCore || relative(privateCore, candidate) !== '') roots.push(candidate);
    }
    if (directory === dirname(directory)) return roots;
  }
}

function resolveCoreEntry(entryFile: string, mode: CoreResolutionMode): string {
  if (mode === 'require') {
    return pathToFileURL(createRequire(entryFile).resolve(packageName)).href;
  }

  const parentURL = pathToFileURL(entryFile).href;
  const probe = '#minahasa-project-core';
  // Use Node's import conditions with the application's parent URL. The hook
  // exists only during synchronous resolution and never loads a module.
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === probe && context.parentURL === import.meta.url) {
        return nextResolve(packageName, { ...context, parentURL });
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    return import.meta.resolve(probe);
  } finally {
    hook.deregister();
  }
}

function containsEntry(root: string, entry: string): boolean {
  const subpath = relative(root, entry);
  return (
    subpath !== '' && subpath !== '..' && !subpath.startsWith('..' + sep) && !isAbsolute(subpath)
  );
}

/**
 * Inspect from the file whose code imports or requires core, using the mode
 * of that access after any TypeScript transform. No core or app code runs here.
 */
export function inspectProjectCore(importer: string, mode: CoreResolutionMode): ProjectCore {
  const importerUrl = pathToFileURL(resolve(importer)).href;
  const entryFile = fileURLToPath(import.meta.resolve(importerUrl));
  const roots = findProjectPackageDirectories(entryFile);
  const nearest = roots[0];
  if (!nearest) {
    throw new ProjectCoreError(
      'CORE_NOT_FOUND',
      `No project ${packageName} found for "${entryFile}".`,
    );
  }

  let entryUrl: string;
  let manifestPath: string;
  try {
    entryUrl = resolveCoreEntry(entryFile, mode);
    const resolvedEntry = fileURLToPath(entryUrl);
    if (!statSync(resolvedEntry).isFile()) throw new Error('The resolved entry is not a file.');
    const realEntry = realpathSync.native(resolvedEntry);
    const root = roots.find((candidate) =>
      containsEntry(realpathSync.native(candidate), realEntry),
    );
    if (!root) throw new Error('The resolved entry is outside the project package.');
    manifestPath = join(root, 'package.json');
  } catch (cause) {
    // A malformed root manifest can also make Node's entry resolution fail.
    const coreMetadata = readCoreManifest(join(nearest, 'package.json'));
    throw new ProjectCoreError(
      'INVALID_CORE_ENTRY',
      `Cannot resolve the ${mode} entry of project ${packageName} from "${entryFile}".`,
      { cause, coreMetadata },
    );
  }

  return { manifestPath, ...readCoreManifest(manifestPath), mode, entryUrl };
}

export function validateProjectCore(
  core: ProjectCore,
  supportedApiVersions: readonly number[],
): void {
  if (
    !Array.isArray(supportedApiVersions) ||
    !supportedApiVersions.length ||
    !Array.from(supportedApiVersions).every(isApiVersion) ||
    new Set(supportedApiVersions).size !== supportedApiVersions.length
  ) {
    throw new ProjectCoreError(
      'INVALID_CLI_API_SUPPORT',
      'Supported CLI API versions must be a nonempty list of unique positive integers.',
    );
  }
  if (core.apiVersion === undefined) {
    throw new ProjectCoreError(
      'MISSING_CORE_API',
      `Project ${packageName}@${core.version} has no cliApiVersion in "${core.manifestPath}".`,
    );
  }
  if (!supportedApiVersions.includes(core.apiVersion)) {
    throw new ProjectCoreError(
      'UNSUPPORTED_CORE_API',
      `Project ${packageName}@${core.version} requires CLI API ${core.apiVersion}. Supported: ${supportedApiVersions.join(', ')}.`,
    );
  }
}

const apiExports = {
  default: 'function',
  Minahasa: 'function',
  MinahasaError: 'function',
  defineApp: 'function',
  applicationProviderKey: 'symbol',
  SingleApplicationManager: 'function',
  minahasaDefaultOptions: 'object',
  envLoader: 'function',
  portChecker: 'function',
  printBanner: 'function',
} as const;

export type ProjectCoreRuntime = Pick<typeof import('minahasa'), keyof typeof apiExports>;

/** Validate compatibility before evaluating the selected package entry. */
export async function loadProjectCore(
  core: ProjectCore,
  supportedApiVersions: readonly number[],
): Promise<ProjectCoreRuntime> {
  validateProjectCore(core, supportedApiVersions);

  let runtime: unknown;
  try {
    if (core.mode === 'require') {
      runtime = createRequire(import.meta.url)(fileURLToPath(core.entryUrl));
    } else {
      const namespace = (await import(core.entryUrl)) as Record<string, unknown>;
      // Node exposes the complete module.exports even when named CJS
      // exports cannot be inferred by its static analysis.
      const commonJs = namespace['module.exports'];
      runtime = commonJs !== undefined && commonJs === namespace['default'] ? commonJs : namespace;
    }
  } catch (cause) {
    throw new ProjectCoreError(
      'CORE_LOAD_FAILED',
      `Cannot load project ${packageName}@${core.version} from "${core.entryUrl}".`,
      { cause },
    );
  }

  const missing = Object.entries(apiExports).filter(([name, type]) => {
    if (!runtime || (typeof runtime !== 'object' && typeof runtime !== 'function')) return true;
    const value = (runtime as Record<string, unknown>)[name];
    return type === 'object' ? !isRecord(value) : typeof value !== type;
  });
  if (missing.length) {
    throw new ProjectCoreError(
      'MISSING_CORE_EXPORT',
      `Project ${packageName}@${core.version} has missing or invalid exports: ${missing.map(([name]) => name).join(', ')}.`,
    );
  }
  return runtime as ProjectCoreRuntime;
}
