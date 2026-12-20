import { existsSync, readdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';

const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_WATCH_EXTENSIONS = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'] as const;
const DEFAULT_IGNORED_DIRS = [
  'node_modules',
  '.git',
  '.minahasa',
  'dist',
  'build',
  '.turbo',
  'coverage',
] as const;

export interface VirtualHostWatcherOptions {
  /** Default: entryPointPath's dir */
  watchDir?: string | undefined;
  /** Root directory for env files. Default: current working directory. */
  appRoot?: string | undefined;
  /** Default: 150 */
  debounceMs?: number | undefined;
  /** Ext to watch. Default: ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'] */
  extensions?: readonly string[] | undefined;
  /** Exclude files and dirs. Default: ['node_modules', '.git', 'dist', 'build', '.turbo', 'coverage'] */
  ignoredDirs?: readonly string[] | undefined;
  onReload: (changedFiles: readonly string[]) => void | Promise<void>;
  onError?: ((error: Error, changedFiles: readonly string[]) => void) | undefined;
  /** AbortSignal opsional untuk menghentikan watcher secara otomatis */
  signal?: AbortSignal | undefined;
}

export interface VirtualHostWatcher {
  /** Dir to watch */
  readonly watchDir: string;
  /** Manually reload the application */
  reload: (changedFiles?: readonly string[]) => Promise<void>;
  /** Stop watching and wait for a reload already in progress. */
  close: () => Promise<void>;
}

function resolveWatchDirectory(entryPointPath: string, customWatchDir?: string): string {
  if (customWatchDir) {
    return resolve(customWatchDir);
  }

  const resolvedEntry = resolve(entryPointPath);
  if (existsSync(resolvedEntry) && statSync(resolvedEntry).isDirectory()) {
    return resolvedEntry;
  }

  return dirname(resolvedEntry);
}

function normalizeExtension(ext: string): string {
  const lower = ext.toLowerCase();
  return lower.startsWith('.') ? lower : `.${lower}`;
}

function shouldIgnorePath(
  relativePath: string,
  allowedExtensions: ReadonlySet<string>,
  ignoredDirs: ReadonlySet<string>,
): boolean {
  const segments = relativePath.split(/[/\\]+/).filter((part) => part.length > 0);
  if (segments.length === 0) {
    return true;
  }

  for (const segment of segments) {
    if (ignoredDirs.has(segment)) {
      return true;
    }
  }

  const fileName = segments[segments.length - 1];
  if (!fileName || fileName.endsWith('~') || fileName.endsWith('.d.ts')) {
    return true;
  }

  const ext = extname(fileName).toLowerCase();
  return !allowedExtensions.has(ext);
}

function toError(err: unknown): Error {
  if (err instanceof Error) {
    return err;
  }
  return new Error(typeof err === 'string' ? err : 'Unknown error while reloading the application');
}

export function isEnvFileName(name: string): boolean {
  return (
    name === basename(name) &&
    !name.endsWith('~') &&
    (name === '.env' || (name.startsWith('.env.') && name.length > '.env.'.length))
  );
}

/**
 * Watches the consumer directory and serializes reloads.
 */
export function watchVirtualHosts(
  entryPointPath: string,
  options: VirtualHostWatcherOptions,
): VirtualHostWatcher {
  const watchDir = resolveWatchDirectory(entryPointPath, options.watchDir);
  const appRoot = resolve(options.appRoot ?? process.cwd());
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const allowedExtensions = new Set(
    (options.extensions ?? DEFAULT_WATCH_EXTENSIONS).map(normalizeExtension),
  );
  const ignoredDirs = new Set(options.ignoredDirs ?? DEFAULT_IGNORED_DIRS);
  const pendingFiles = new Set<string>();
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let activeReload: Promise<void> | undefined;
  let manualReloadQueued = false;
  let isClosed = false;
  const watchers: FSWatcher[] = [];
  const envFiles = new Set<string>();

  const clearDebounce = (): void => {
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
  };

  const executeReload = (manualFiles?: readonly string[]): Promise<void> => {
    if (isClosed) {
      return Promise.resolve();
    }

    if (manualFiles) {
      for (const file of manualFiles) {
        pendingFiles.add(file);
      }
    }

    if (activeReload) {
      manualReloadQueued = true;
      return activeReload;
    }

    clearDebounce();
    manualReloadQueued = false;
    const changedFiles = Array.from(pendingFiles);
    pendingFiles.clear();

    activeReload = Promise.resolve()
      .then(() => {
        if (!isClosed) return options.onReload(changedFiles);
      })
      .catch((error: unknown) => options.onError?.(toError(error), changedFiles))
      .finally(() => {
        activeReload = undefined;
        if (
          !isClosed &&
          (manualReloadQueued || (debounceTimer === undefined && pendingFiles.size > 0))
        ) {
          void executeReload();
        }
      });
    return activeReload;
  };

  const scheduleReload = (file: string): void => {
    pendingFiles.add(file);
    clearDebounce();

    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      if (!activeReload) void executeReload();
    }, debounceMs);
  };

  const reportWatchError = (error: unknown): void => {
    if (!isClosed) options.onError?.(toError(error), []);
  };

  const stop = (): void => {
    if (isClosed) {
      return;
    }
    isClosed = true;

    clearDebounce();
    pendingFiles.clear();
    for (const watcher of watchers) watcher.close();
    watchers.length = 0;
    envFiles.clear();

    options.signal?.removeEventListener('abort', stop);
  };

  if (options.signal?.aborted) {
    stop();
  } else {
    try {
      const sourceWatcher = watch(watchDir, { recursive: true }, (_eventType, filename) => {
        if (!filename || isClosed) return;
        const relativePath = String(filename);
        if (!shouldIgnorePath(relativePath, allowedExtensions, ignoredDirs)) {
          scheduleReload(resolve(watchDir, relativePath));
        }
      });
      watchers.push(sourceWatcher);
      sourceWatcher.on('error', reportWatchError);

      const rootWatcher = watch(appRoot, { recursive: false }, (_eventType, filename) => {
        if (!filename || isClosed) return;
        const name = String(filename);
        if (!isEnvFileName(name)) return;
        const file = resolve(appRoot, name);
        let isFile: boolean;
        try {
          isFile = statSync(file, { throwIfNoEntry: false })?.isFile() === true;
        } catch (error) {
          reportWatchError(error);
          return;
        }
        if (isFile) {
          envFiles.add(file);
          scheduleReload(file);
        } else if (envFiles.delete(file)) {
          scheduleReload(file);
        }
      });
      watchers.push(rootWatcher);
      rootWatcher.on('error', reportWatchError);

      // Remember existing files so deletion can be distinguished from directory events.
      for (const name of readdirSync(appRoot)) {
        if (!isEnvFileName(name)) continue;
        const file = resolve(appRoot, name);
        if (statSync(file, { throwIfNoEntry: false })?.isFile()) envFiles.add(file);
      }
      options.signal?.addEventListener('abort', stop, { once: true });
    } catch (error) {
      stop();
      throw error;
    }
  }

  return {
    watchDir,
    reload: executeReload,
    async close() {
      stop();
      await activeReload;
    },
  };
}
