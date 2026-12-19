import { existsSync, statSync, watch, type FSWatcher } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';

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

/**
 * Watches the consumer directory and serializes reloads.
 */
export function watchVirtualHosts(
  entryPointPath: string,
  options: VirtualHostWatcherOptions,
): VirtualHostWatcher {
  const watchDir = resolveWatchDirectory(entryPointPath, options.watchDir);
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const allowedExtensions = new Set(
    (options.extensions ?? DEFAULT_WATCH_EXTENSIONS).map(normalizeExtension),
  );
  const ignoredDirs = new Set(options.ignoredDirs ?? DEFAULT_IGNORED_DIRS);
  const pendingFiles = new Set<string>();
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let activeReload: Promise<void> | undefined;
  let hasQueuedReload = false;
  let isClosed = false;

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
      hasQueuedReload = true;
      return activeReload;
    }

    const changedFiles = Array.from(pendingFiles);
    pendingFiles.clear();

    activeReload = Promise.resolve()
      .then(() => {
        if (!isClosed) return options.onReload(changedFiles);
      })
      .catch((error: unknown) => options.onError?.(toError(error), changedFiles))
      .finally(() => {
        activeReload = undefined;
        if (!isClosed && (hasQueuedReload || pendingFiles.size > 0)) {
          hasQueuedReload = false;
          void executeReload();
        }
      });
    return activeReload;
  };

  const scheduleReload = (relativeFile: string): void => {
    if (isClosed) {
      return;
    }

    pendingFiles.add(resolve(watchDir, relativeFile));

    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
    }

    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      void executeReload();
    }, debounceMs);
  };

  const watcher: FSWatcher = watch(watchDir, { recursive: true }, (_eventType, filename) => {
    if (!filename || isClosed) {
      return;
    }

    const relativePath = typeof filename === 'string' ? filename : String(filename);
    if (shouldIgnorePath(relativePath, allowedExtensions, ignoredDirs)) {
      return;
    }

    scheduleReload(relativePath);
  });

  watcher.on('error', (error: unknown) => {
    if (!isClosed && options.onError) {
      options.onError(toError(error), []);
    }
  });

  const stop = (): void => {
    if (isClosed) {
      return;
    }
    isClosed = true;

    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }

    pendingFiles.clear();
    watcher.close();

    if (options.signal) {
      options.signal.removeEventListener('abort', stop);
    }
  };

  if (options.signal) {
    if (options.signal.aborted) {
      stop();
    } else {
      options.signal.addEventListener('abort', stop, { once: true });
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
