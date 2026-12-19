import { existsSync, readFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as nodeModule from 'node:module';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MinahasaError, defineApp, type AppDefinition, applicationProviderKey } from 'minahasa';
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
const activeCompilations = new Map<string, ReadonlyMap<string, string> | undefined>();
const latestCompilations = new Map<string, ReadonlyMap<string, string>>();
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
function clearConsumerRequireCache(entryFilePath: string): void {
  const rootDir = normalizeForCompare(dirname(entryFilePath));
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
  const nodeModulesSegment = `${sep}node_modules${sep}`;

  for (const cachedKey of Object.keys(cjsRequire.cache)) {
    const normalizedKey = normalizeForCompare(cachedKey);
    if (
      (normalizedKey === rootDir || normalizedKey.startsWith(rootPrefix)) &&
      !normalizedKey.includes(nodeModulesSegment)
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
          throw new MinahasaError(`Module not found in development source snapshot: ${specifier}`);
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
      if (file) return { format: file.format, source: file.source, shortCircuit: true };
      const loaded = nextLoad(url, context);

      if (!url.startsWith('file:') || url.includes('/node_modules/')) {
        return loaded;
      }

      if (loaded.format === 'module-typescript' || loaded.format === 'commonjs-typescript') {
        const compiled = getCompiledSource(url);
        if (compiled !== undefined) {
          return {
            format: loaded.format === 'module-typescript' ? 'module' : 'commonjs',
            source: compiled,
            shortCircuit: true,
          };
        }
        if (typeof mod.stripTypeScriptTypes !== 'function') return loaded;
        const filePath = fileURLToPath(url);
        const source = decodeLoadedSource(loaded.source, url);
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

function hasProvider(value: unknown): boolean {
  return typeof value === 'object' && value !== null && applicationProviderKey in value;
}

function findAppDefinition(mod: Record<string, unknown>): AppDefinition | undefined {
  const outer = mod['default'];
  const inner = isPlainObject(outer) ? outer['default'] : undefined;
  for (const candidate of [outer, inner]) {
    if (!isPlainObject(candidate)) continue;
    if ('vhosts' in candidate || 'app' in candidate) {
      // Legacy maps can use either key as a host name. Collect and validate them below.
      const values = Object.values(candidate);
      if (values.length && values.every(hasProvider)) break;
      // A CJS wrapper can expose app or vhosts as named hosts alongside its default map.
      if (
        candidate === outer &&
        isPlainObject(inner) &&
        !hasProvider(inner) &&
        Object.keys(inner).length > 0 &&
        Object.values(inner).every(hasProvider) &&
        Object.entries(candidate).every(
          ([key, value]) =>
            key === 'default' || key === '__esModule' || (hasProvider(value) && mod[key] === value),
        )
      ) {
        continue;
      }
      return defineApp(candidate as AppDefinition);
    }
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
  if (isPlainObject(inner) && !hasProvider(inner)) collect(inner, false);
  else if (isPlainObject(outer)) collect(outer, false);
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

/**
 * Memuat modul consumer secara fresh (tanpa cache) untuk ESM, CommonJS, dan TypeScript.
 */
async function importFreshUniversalModule(
  filePath: string,
  snapshot?: SourceSnapshot,
): Promise<Record<string, unknown>> {
  const ext = extname(filePath).toLowerCase();
  const isTypeScript = TS_EXTENSIONS.has(ext);
  const compiled =
    isTypeScript && !snapshot ? await compileDevTypeScript(process.cwd()) : undefined;

  ensureTsHooks();
  clearConsumerRequireCache(filePath);

  const entryUrl = pathToFileURL(filePath);
  const entry = entryUrl.href;
  const version = `${randomUUID()}:${entry}`;
  if (snapshot) snapshots.set(version, snapshot);
  entryUrl.searchParams.set(CACHE_BUST_PARAM, version);
  activeCompilations.set(version, compiled);

  try {
    const imported = await nativeImport(entryUrl.href);
    // Dynamic imports can run after startup. Keep the newest output for each entry.
    if (compiled) latestCompilations.set(entry, compiled);
    else latestCompilations.delete(entry);
    return imported;
  } catch (error: unknown) {
    snapshots.delete(version);
    const err = error as { code?: string };

    if (TS_EXTENSIONS.has(ext) && err?.code === 'ERR_UNKNOWN_FILE_EXTENSION') {
      throw new Error(
        `Runtime (${process.version}) belum mendukung native TypeScript untuk "${filePath}". Gunakan Node.js >= 22.18 atau arahkan entryPointPath ke file hasil build (.js/.mjs/.cjs).`,
      );
    }

    if (isTypeScript && !compiled && error instanceof SyntaxError) {
      throw new MinahasaError(
        `Cannot load TypeScript entry ${filePath}: ${error.message}. For decorators or other compiler options, install TypeScript in the project and provide tsconfig.json.`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    activeCompilations.delete(version);
  }
}

/**
 * Loads the entry point with a fresh module graph on each call.
 */
export function createAppLoader(
  entryPointPath: string,
): (snapshot?: SourceSnapshot) => Promise<AppDefinition | undefined> {
  return async (snapshot) => {
    const snapshotEntry = resolve(entryPointPath);
    const resolvedFile = snapshot?.files[pathToFileURL(snapshotEntry).href]
      ? snapshotEntry
      : resolveEntryFile(entryPointPath);

    if (!resolvedFile) {
      return undefined;
    }

    const loadedModule = await importFreshUniversalModule(resolvedFile, snapshot);

    return findAppDefinition(loadedModule);
  };
}
