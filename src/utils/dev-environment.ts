import { basename, dirname } from 'node:path';
import { Worker } from 'node:worker_threads';
import { CliError } from './cli-error.js';
import type { ProjectCore } from './project-core.js';
import { isEnvFileName } from './watch-virtual-host.js';

type EnvEntry = readonly [key: string, value: string];
type EnvChange = readonly [key: string, value: string | undefined];

export type DevEnvironmentSnapshot = {
  entries: readonly EnvEntry[];
  loadedFiles: string[];
};

export const reservedDevKeys = [
  'NODE_ENV',
  'NODE_UNIQUE_ID',
  'NODE_CHANNEL_FD',
  'NODE_CHANNEL_SERIALIZATION_MODE',
  'NODE_CLUSTER_SCHED_POLICY',
  'MINAHASA_DEV',
  'MINAHASA_PRODUCTION',
  'MINAHASA_DEV_WATCH_ROOT_PATH',
  'MINAHASA_LISTEN_PORT',
  'MINAHASA_LISTEN_HOST',
  'MINAHASA_CLUSTER_BOOTSTRAP',
] as const;

export function environmentKey(key: string): string {
  return process.platform === 'win32' ? key.toUpperCase() : key;
}

export class DevEnvironment {
  private readonly inherited = { ...process.env };

  constructor(
    private readonly root: string,
    private readonly core: ProjectCore,
  ) {}

  changed(files: readonly string[]): boolean {
    return files.some(
      (file) =>
        environmentKey(dirname(file)) === environmentKey(this.root) &&
        isEnvFileName(basename(file)),
    );
  }

  async read(signal?: AbortSignal): Promise<DevEnvironmentSnapshot> {
    signal?.throwIfAborted();
    const failure = new CliError('Could not read the development environment files.');
    const worker = new Worker(new URL('./read-dev-environment.js', import.meta.url), {
      env: this.inherited,
      workerData: { root: this.root, core: this.core },
      execArgv: [],
    });
    const abort = () => void worker.terminate();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      return await new Promise<DevEnvironmentSnapshot>((resolve, reject) => {
        worker.once('message', (result: DevEnvironmentSnapshot | null) => {
          if (result) resolve(result);
          else reject(failure);
        });
        worker.once('error', () => reject(failure));
        worker.once('exit', () => reject(signal?.reason ?? failure));
      });
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }
}

export function applyEnvironment(entries: readonly EnvChange[]): void {
  for (const [key, value] of entries) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** Park each side's values while lifecycle hooks on the other side run. */
export class EnvironmentSwitch {
  private candidate: EnvChange[];
  private previous: EnvChange[] | undefined;

  constructor(current: DevEnvironmentSnapshot, next: DevEnvironmentSnapshot) {
    const changed = new Map<string, EnvChange>();
    for (const [key] of current.entries) changed.set(environmentKey(key), [key, undefined]);
    for (const entry of next.entries) changed.set(environmentKey(entry[0]), entry);
    this.candidate = [...changed.values()];
  }

  useCandidate(): void {
    if (this.previous) return;
    this.previous = this.candidate.map(([key]) => [key, process.env[key]]);
    applyEnvironment(this.candidate);
  }

  usePrevious(): void {
    if (!this.previous) return;
    this.candidate = this.previous.map(([key]) => [key, process.env[key]]);
    applyEnvironment(this.previous);
    this.previous = undefined;
  }
}
