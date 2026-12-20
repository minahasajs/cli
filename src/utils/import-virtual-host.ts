import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as nodeModule from 'node:module';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AppDefinition } from 'minahasa';
import { CliError } from './cli-error.js';
import { loadRuntime, type ProjectRuntime } from './project-runtime.js';
import { compileDevTypeScript } from './compile-dev-typescript.js';
import type { SourceSnapshot } from './dev-source-snapshot.js';

const CANDIDATE_EXTENSIONS = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'];
const TS_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.tsx']);
const KNOWN_MODULE_EXTENSIONS = new Set([
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.json',
  '.node',
]);
const TS_FIRST_CANDIDATES = [
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.mts',
  '/index.cts',
  '/index.tsx',
  '/index.js',
  '/index.mjs',
  '/index.cjs',
];
const JS_FIRST_CANDIDATES = [
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '/index.js',
  '/index.mjs',
  '/index.cjs',
  '/index.ts',
  '/index.mts',
  '/index.cts',
];
const JS_TO_TS_EXT_MAP: Record<string, string> = {
  '.js': '.ts',
  '.jsx': '.tsx',
  '.mjs': '.mts',
  '.cjs': '.cts',
};

const TS_HOOKS_SYMBOL = Symbol.for('minahasa.ts-hooks.registered');
const CACHE_BUST_PARAM = '__minahasa_v';
const commonJsEntries = new Map<string, string>();
const activeCompilations = new Map<string, ReadonlyMap<string, string> | undefined>();
const latestCompilations = new Map<string, ReadonlyMap<string, string>>();
const linkedCoreRoots = new Map<string, string>();
const snapshots = new Map<string, SourceSnapshot>();

/** Release a retired generation after its handlers and cleanup have finished. */
export function releaseAppSnapshot(snapshot: SourceSnapshot | undefined): void {
  if (!snapshot) return;
  for (const [version, value] of snapshots) if (value === snapshot) snapshots.delete(version);
}

function getCompiledSource(url: string): string | undefined {
  const parsed = new URL(url);
  const version = parsed.searchParams.get(CACHE_BUST_PARAM);
  if (!version) return undefined;
  parsed.search = '';
  const entry = version.slice(version.indexOf(':') + 1);
  const sources = activeCompilations.has(version)
    ? activeCompilations.get(version)
    : latestCompilations.get(entry);
  return sources?.get(parsed.href);
}

interface ResolveContext {
  parentURL?: string | undefined;
  conditions: string[];
}

interface ResolveResult {
  url: string;
  format?: string | undefined;
  shortCircuit?: boolean | undefined;
}

interface LoadContext {
  format?: string | null | undefined;
  conditions: string[];
  importAttributes: Record<string, string>;
}

interface LoadResult {
  format: string;
  source?: string | ArrayBuffer | ArrayBufferView | undefined;
  shortCircuit?: boolean | undefined;
}

interface NodeModuleWithHooks {
  registerHooks?: (hooks: {
    resolve?: (
      specifier: string,
      context: ResolveContext,
      nextResolve: (specifier: string, context?: ResolveContext) => ResolveResult,
    ) => ResolveResult;
    load?: (
      url: string,
      context: LoadContext,
      nextLoad: (url: string, context?: LoadContext) => LoadResult,
    ) => LoadResult;
  }) => unknown;
  stripTypeScriptTypes?: (
    code: string,
    options?: {
      mode?: 'strip' | 'transform' | undefined;
      sourceMap?: boolean | undefined;
      sourceUrl?: string | undefined;
    },
  ) => string;
}

/**
 * Menggunakan `new Function` agar `tsc` (saat build framework ke target CommonJS)
 * tidak mengubah `import()` menjadi `require()`, sehingga `file://` URL dan
 * top-level `await` pada entry point consumer tetap berjalan normal.
 */
const nativeImport = new Function('specifier', 'return import(specifier)') as (
  specifier: string,
) => Promise<Record<string, unknown>>;

const cjsRequire = nodeModule.createRequire(pathToFileURL(resolve(process.cwd(), 'noop.js')).href);

function normalizeForCompare(targetPath: string): string {
  const resolved = resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Menghapus cache CommonJS (`require.cache`) untuk seluruh file di dalam
 * direktori consumer (mengabaikan `node_modules`) agar reload watcher selalu fresh.
 */
function clearConsumerRequireCache(entryFilePath: string, coreDirectory: string): void {
  const rootDir = normalizeForCompare(dirname(entryFilePath));
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
  const nodeModulesSegment = `${sep}node_modules${sep}`;
  const corePrefix = normalizeForCompare(coreDirectory) + sep;

  for (const cachedKey of Object.keys(cjsRequire.cache)) {
    const normalizedKey = normalizeForCompare(cachedKey);
    if (
      (normalizedKey === rootDir || normalizedKey.startsWith(rootPrefix)) &&
      !normalizedKey.includes(nodeModulesSegment) &&
      !normalizedKey.startsWith(corePrefix)
    ) {
      delete cjsRequire.cache[cachedKey];
    }
  }
}

/**
 * Menyebarkan query versi ke seluruh import lokal consumer agar modul ESM/TS
 * ikut dimuat ulang saat watcher berjalan, tanpa menduplikasi `node_modules`.
 */
function attachCacheBustVersion(result: ResolveResult, version: string | null): ResolveResult {
  if (!version || !result.url.startsWith('file:') || result.url.includes('/node_modules/')) {
    return result;
  }

  // Node can pass a canonical file URL instead of the bare package name
  // when loading CommonJS through import(). Workspace links lose node_modules.
  const entry = version.slice(version.indexOf(':') + 1);
  const coreRoot = linkedCoreRoots.get(entry);
  if (coreRoot && result.url.startsWith(coreRoot)) return result;

  const parsedUrl = new URL(result.url);
  if (parsedUrl.searchParams.get(CACHE_BUST_PARAM) === version) {
    return result;
  }

  parsedUrl.searchParams.set(CACHE_BUST_PARAM, version);
  return {
    ...result,
    url: parsedUrl.href,
  };
}

function getExtensionlessCandidates(parentURL: string): readonly string[] {
  try {
    const parentExt = extname(fileURLToPath(parentURL)).toLowerCase();
    return TS_EXTENSIONS.has(parentExt) ? TS_FIRST_CANDIDATES : JS_FIRST_CANDIDATES;
  } catch {
    return TS_FIRST_CANDIDATES;
  }
}

function decodeLoadedSource(
  source: string | ArrayBuffer | ArrayBufferView | undefined,
  url: string,
): string {
  if (typeof source === 'string') {
    return source;
  }

  if (source instanceof ArrayBuffer) {
    return Buffer.from(source).toString('utf8');
  }

  if (ArrayBuffer.isView(source)) {
    return Buffer.from(source.buffer, source.byteOffset, source.byteLength).toString('utf8');
  }

  return readFileSync(fileURLToPath(url), 'utf8');
}

function detectTransformedTsFormat(
  filePath: string,
  originalFormat: string,
  transformedSource: string,
): 'module' | 'commonjs' {
  if (originalFormat === 'module-typescript') {
    return 'module';
  }

  const ext = extname(filePath).toLowerCase();
  if (ext === '.mts') return 'module';
  if (ext === '.cts') return 'commonjs';

  if (/^\s*(?:import\s+[\w*{'"`]|export\s+)/m.test(transformedSource)) {
    return 'module';
  }

  return 'commonjs';
}

/**
 * Mendaftarkan hook bawaan `node:module` (sekali per proses via global symbol) untuk:
 * 1. Resolve import/require relatif `.js` -> `.ts`, extensionless, maupun directory import (`/index.*`),
 *    termasuk nama folder/file yang mengandung titik (seperti domain devtunnels).
 * 2. Menyebarkan query cache-bust ke seluruh import lokal consumer.
 * 3. Transformasi TypeScript (`mode: 'transform'`) untuk parameter property / `enum`.
 */
function ensureTsHooks(): void {
  const globalStore = globalThis as Record<symbol, boolean | undefined>;
  if (globalStore[TS_HOOKS_SYMBOL]) return;
  globalStore[TS_HOOKS_SYMBOL] = true;

  const mod = nodeModule as NodeModuleWithHooks;
  if (typeof mod.registerHooks !== 'function') {
    return;
  }

  mod.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('file:')) {
        const target = new URL(specifier);
        const version = target.searchParams.get(CACHE_BUST_PARAM);
        target.search = '';
        const file = version ? snapshots.get(version)?.files[target.href] : undefined;
        if (file) return { url: specifier, format: file.format, shortCircuit: true };
      }
      let version: string | null = null;
      const parentURL = context.parentURL;

      if (parentURL && parentURL.startsWith('file:')) {
        try {
          version = new URL(parentURL).searchParams.get(CACHE_BUST_PARAM);
        } catch {
          version = null;
        }
      }

      const snapshot = version ? snapshots.get(version) : undefined;
      if (snapshot && parentURL && (specifier.startsWith('.') || specifier.startsWith('file:'))) {
        const target = new URL(specifier, parentURL);
        target.search = '';
        const base = target.href.replace(/\/$/, '');
        const extension = extname(target.pathname);
        const mapped = JS_TO_TS_EXT_MAP[extension];
        const candidates = [
          target.href,
          ...(mapped ? [base.slice(0, -extension.length) + mapped] : []),
          ...(!KNOWN_MODULE_EXTENSIONS.has(extension)
            ? getExtensionlessCandidates(parentURL).map((suffix) => base + suffix)
            : []),
        ];
        for (const candidate of candidates) {
          const file = snapshot.files[candidate];
          if (file)
            return {
              url: candidate + '?' + CACHE_BUST_PARAM + '=' + encodeURIComponent(version!),
              format: file.format,
              shortCircuit: true,
            };
        }
        try {
          const resolved = nextResolve(specifier, context);
          const canonical = new URL(resolved.url);
          canonical.search = '';
          const file = snapshot.files[canonical.href];
          if (file) return attachCacheBustVersion({ ...resolved, format: file.format }, version);
          if (!canonical.href.startsWith(snapshot.root))
            return attachCacheBustVersion(resolved, version);
        } catch {
          // A captured file can still load after it is removed from disk.
        }
        if (target.href.startsWith(snapshot.root) && extension !== '.node')
          throw new CliError(`Module not found in development source snapshot: ${specifier}`);
      }

      try {
        return attachCacheBustVersion(nextResolve(specifier, context), version);
      } catch (error: unknown) {
        const err = error as { code?: string };

        if (
          (err?.code === 'ERR_MODULE_NOT_FOUND' ||
            err?.code === 'MODULE_NOT_FOUND' ||
            err?.code === 'ERR_UNSUPPORTED_DIR_IMPORT') &&
          parentURL &&
          parentURL.startsWith('file:') &&
          !parentURL.includes('/node_modules/') &&
          (specifier.startsWith('./') || specifier.startsWith('../'))
        ) {
          const [rawSpecifierPath = specifier] = specifier.split('?');
          const ext = extname(rawSpecifierPath).toLowerCase();
          const mappedTsExt = JS_TO_TS_EXT_MAP[ext];

          if (mappedTsExt) {
            const tsSpecifier = `${rawSpecifierPath.slice(0, -ext.length)}${mappedTsExt}`;
            try {
              return attachCacheBustVersion(nextResolve(tsSpecifier, context), version);
            } catch {
              // Lanjut lempar error asli jika file .ts tidak ditemukan
            }
          } else if (!KNOWN_MODULE_EXTENSIONS.has(ext)) {
            const normalizedBase =
              rawSpecifierPath === '.' || rawSpecifierPath === '..'
                ? rawSpecifierPath
                : rawSpecifierPath.replace(/\/+$/, '');
            const candidates = getExtensionlessCandidates(parentURL);

            for (const suffix of candidates) {
              try {
                return attachCacheBustVersion(
                  nextResolve(`${normalizedBase}${suffix}`, context),
                  version,
                );
              } catch {
                // Coba kandidat berikutnya
              }
            }
          }
        }

        throw error;
      }
    },

    load(url, context, nextLoad) {
      const parsed = new URL(url);
      const version = parsed.searchParams.get(CACHE_BUST_PARAM);
      parsed.search = '';
      const file = version ? snapshots.get(version)?.files[parsed.href] : undefined;
      // Retain only the entry being evaluated, including the source of a reload snapshot.
      function trackEntry(source: string) {
        if (version?.endsWith(':' + parsed.href) && activeCompilations.has(version))
          commonJsEntries.set(version, source);
      }
      if (file) {
        if (file.format === 'commonjs') trackEntry(file.source);
        return { format: file.format, source: file.source, shortCircuit: true };
      }
      const loaded = nextLoad(url, context);

      if (!url.startsWith('file:') || url.includes('/node_modules/')) {
        return loaded;
      }

      if (loaded.format === 'module-typescript' || loaded.format === 'commonjs-typescript') {
        const compiled = getCompiledSource(url);
        if (compiled !== undefined) {
          if (loaded.format === 'commonjs-typescript') trackEntry(compiled);
          return {
            format: loaded.format === 'module-typescript' ? 'module' : 'commonjs',
            source: compiled,
            shortCircuit: true,
          };
        }
        if (typeof mod.stripTypeScriptTypes !== 'function') return loaded;
        const filePath = fileURLToPath(url);
        const source = decodeLoadedSource(loaded.source, url);
        if (loaded.format === 'commonjs-typescript') trackEntry(source);
        const transformed = mod.stripTypeScriptTypes(source, {
          mode: 'transform',
          sourceMap: true,
          sourceUrl: url,
        });

        return {
          format: detectTransformedTsFormat(filePath, loaded.format, transformed),
          source: transformed,
          shortCircuit: true,
        };
      }

      if (loaded.format === 'commonjs') {
        const source = decodeLoadedSource(loaded.source, url);
        trackEntry(source);
        if (
          /^\s*(?:import\s+[\w*{'"`]|export\s+)/m.test(source) &&
          !/\b(?:module\.exports|exports\.)\b/.test(source)
        ) {
          const hasRequireCall = /\brequire\s*\(/.test(source);
          const moduleSource = hasRequireCall
            ? `import { createRequire as __minahasaCreateRequire } from 'node:module';\nconst require = __minahasaCreateRequire(import.meta.url);\n${source}`
            : source;

          return {
            format: 'module',
            source: moduleSource,
            shortCircuit: true,
          };
        }
      }

      return loaded;
    },
  });
}

/**
 * Mencari path file valid meskipun entryPointPath ditulis tanpa ekstensi.
 */
function resolveEntryFile(entryPointPath: string): string | undefined {
  const absolutePath = resolve(entryPointPath);

  if (existsSync(absolutePath) && statSync(absolutePath).isFile()) return absolutePath;

  for (const ext of CANDIDATE_EXTENSIONS) {
    const withExt = `${absolutePath}${ext}`;
    if (existsSync(withExt) && statSync(withExt).isFile()) {
      return withExt;
    }
  }

  return undefined;
}

/**
 * Mengecek apakah value adalah plain object (`{ ... }`), bukan class instance
 * seperti `VirtualHost` maupun array.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const proto: unknown = Object.getPrototypeOf(value);
  if (proto === null || proto === Object.prototype) {
    return true;
  }

  return (
    typeof proto === 'object' &&
    (proto as { constructor?: { name?: string } }).constructor?.name === 'Object'
  );
}

async function assignsHostMap(source: string | undefined): Promise<boolean> {
  if (!source?.includes('module')) return false;
  // Node can synthesize named exports even for module.exports = { main, bad }.
  // Mark free references in a parsed copy so comments, strings and local bindings
  // cannot masquerade as assignments. Never execute the transformed copy.
  const { transform } = await import('esbuild');
  const marker = '__minahasa_' + randomUUID().replaceAll('-', '');
  const { code } = await transform(source, { define: { module: marker } });
  return code.includes(marker + '.exports = {');
}

async function isCommonJsNamespace(
  mod: Record<string, unknown>,
  outer: Record<string, unknown>,
  wrapped: boolean,
  source: string | undefined,
  hasProvider: (value: unknown) => boolean,
): Promise<boolean> {
  if (mod['module.exports'] !== outer) return false;

  // A wrapper can carry metadata that Node does not expose as a named export.
  let namedHost = false;
  for (const [key, value] of Object.entries(outer)) {
    if (key === 'default' || key === '__esModule') continue;
    if (
      (!wrapped || hasProvider(value)) &&
      (!Object.hasOwn(mod, key) || !Object.is(mod[key], value))
    )
      return false;
    if (hasProvider(value)) {
      namedHost = true;
      continue;
    }
    // Leave explicit modes and malformed hooks to the definition validator.
    if (key === 'app' || key === 'vhosts') return false;
    if (
      (key === 'onStartup' || key === 'onShutdown') &&
      value !== undefined &&
      typeof value !== 'function'
    )
      return false;
  }
  return wrapped || (namedHost && !(await assignsHostMap(source)));
}

async function findAppDefinition(
  mod: Record<string, unknown>,
  source: string | undefined,
  { applicationProviderKey, defineApp }: ProjectRuntime['api'],
): Promise<AppDefinition | undefined> {
  function hasProvider(value: unknown): boolean {
    return typeof value === 'object' && value !== null && applicationProviderKey in value;
  }
  function isHostMap(value: Record<string, unknown>): boolean {
    const values = Object.values(value);
    return values.length > 0 && values.every(hasProvider);
  }
  const outer = mod['default'];
  // A pure map owns its key order, even when hosts are named app, vhosts or default.
  let candidate = isPlainObject(outer) ? outer : undefined;
  if (candidate && !isHostMap(candidate)) {
    const inner = candidate['default'];
    const wrapped = isPlainObject(inner) && !hasProvider(inner);
    if (
      (await isCommonJsNamespace(mod, candidate, wrapped, source, hasProvider)) ||
      (wrapped && Object.keys(candidate).every((key) => key === 'default' || key === '__esModule'))
    ) {
      candidate = wrapped ? inner : undefined;
    }
  }

  if (candidate && ('app' in candidate || 'vhosts' in candidate) && !isHostMap(candidate)) {
    // A wrapped single-app definition cannot also contain direct host entries.
    if (
      candidate !== outer &&
      'app' in candidate &&
      !('vhosts' in candidate) &&
      Object.values(candidate).some(hasProvider)
    )
      throw new CliError(
        'Use an Application without a listener for app. Do not mix app and virtual hosts.',
      );
    return defineApp(candidate as AppDefinition);
  }

  const entries = new Map<string, unknown>();
  function collect(source: Record<string, unknown>, named: boolean) {
    for (const [key, value] of Object.entries(source)) {
      const interop = key === '__esModule' || key === 'module.exports';
      if (named) {
        if (key === '__esModule' || key === 'default' || !hasProvider(value)) continue;
      } else if (interop && !hasProvider(value)) continue;
      entries.set(key, value);
    }
  }
  if (candidate) collect(candidate, false);
  collect(mod, true);
  if (!entries.size) return undefined;

  // Named exports override map keys. Only the final values can be aliases.
  const seen = new Set<unknown>();
  for (const [key, value] of entries) {
    if (seen.has(value)) entries.delete(key);
    else seen.add(value);
  }
  return defineApp({ vhosts: Object.fromEntries(entries) } as AppDefinition);
}

// Dynamic import's CJS translator resolves require("./file.js") before the
// TypeScript hooks can map it to file.ts. Enter through native require instead.
function requireTypeScriptEntry(filePath: string, url: string): Record<string, unknown> {
  const hook = nodeModule.registerHooks({
    resolve(specifier, context, next) {
      if (specifier === filePath) return { url, format: 'commonjs-typescript', shortCircuit: true };
      return next(specifier, context);
    },
  });
  try {
    const value = cjsRequire(filePath);
    return { ...value, default: value, 'module.exports': value };
  } finally {
    hook.deregister();
  }
}

async function importFreshUniversalModule(
  filePath: string,
  runtime: ProjectRuntime,
  snapshot?: SourceSnapshot,
): Promise<AppDefinition | undefined> {
  const ext = extname(filePath).toLowerCase();
  const isTypeScript = TS_EXTENSIONS.has(ext);
  const compiled =
    isTypeScript && !snapshot ? await compileDevTypeScript(process.cwd()) : undefined;

  ensureTsHooks();
  const coreDirectory = realpathSync.native(dirname(runtime.core.manifestPath));
  clearConsumerRequireCache(filePath, coreDirectory);

  const entryUrl = pathToFileURL(filePath);
  const entry = entryUrl.href;
  const coreRoot = pathToFileURL(coreDirectory + sep).href;
  if (!coreRoot.includes('/node_modules/')) linkedCoreRoots.set(entry, coreRoot);
  else linkedCoreRoots.delete(entry);
  const version = `${randomUUID()}:${entry}`;
  if (snapshot) snapshots.set(version, snapshot);
  entryUrl.searchParams.set(CACHE_BUST_PARAM, version);
  activeCompilations.set(version, compiled);

  let imported: Record<string, unknown>;
  let source: string | undefined;
  try {
    imported =
      isTypeScript && runtime.core.mode === 'require' && (compiled || snapshot)
        ? requireTypeScriptEntry(filePath, entryUrl.href)
        : await nativeImport(entryUrl.href);
    // Dynamic imports can run after startup. Keep the newest output for each entry.
    if (compiled) latestCompilations.set(entry, compiled);
    else latestCompilations.delete(entry);
    source = commonJsEntries.get(version);
  } catch (error: unknown) {
    snapshots.delete(version);
    const err = error as { code?: string };

    if (TS_EXTENSIONS.has(ext) && err?.code === 'ERR_UNKNOWN_FILE_EXTENSION') {
      throw new Error(
        `Runtime (${process.version}) belum mendukung native TypeScript untuk "${filePath}". Gunakan Node.js >= 22.18 atau arahkan entryPointPath ke file hasil build (.js/.mjs/.cjs).`,
      );
    }

    if (isTypeScript && !compiled && error instanceof SyntaxError) {
      throw new CliError(
        `Cannot load TypeScript entry ${filePath}: ${error.message}. For decorators or other compiler options, install TypeScript in the project and provide tsconfig.json.`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    commonJsEntries.delete(version);
    activeCompilations.delete(version);
  }
  return findAppDefinition(imported, source, runtime.api);
}

/**
 * Loads the entry point with a fresh module graph on each call.
 */
export function createAppLoader(
  entryPointPath: string,
  runtime?: ProjectRuntime,
): (snapshot?: SourceSnapshot) => Promise<AppDefinition | undefined> {
  return async (snapshot) => {
    const snapshotEntry = resolve(entryPointPath);
    const resolvedFile = snapshot?.files[pathToFileURL(snapshotEntry).href]
      ? snapshotEntry
      : resolveEntryFile(entryPointPath);

    if (!resolvedFile) {
      return undefined;
    }

    return importFreshUniversalModule(
      resolvedFile,
      runtime ?? (await loadRuntime(resolvedFile, snapshot)),
      snapshot,
    );
  };
}
