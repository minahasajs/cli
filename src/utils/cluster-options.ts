import os from 'node:os';
import { MinahasaError } from 'minahasa';

export type WorkerCount = number | 'auto';
export type ClusterMode = { enabled: false } | { enabled: true; workers: number };

export function isWorkerCount(value: unknown): value is WorkerCount {
  return (
    value === 'auto' || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1)
  );
}

/** Validate project configuration even when the CLI overrides its worker count. */
export function resolveClusterMode(config: unknown, override?: WorkerCount): ClusterMode {
  let configuredWorkers: WorkerCount | undefined;
  if (config !== undefined && config !== false) {
    if (
      typeof config !== 'object' ||
      config === null ||
      Array.isArray(config) ||
      !('workers' in config) ||
      !isWorkerCount(config.workers)
    ) {
      throw new MinahasaError(
        'cluster must be false or an object with workers set to a positive safe integer or "auto".',
      );
    }
    configuredWorkers = config.workers;
  }
  if (override !== undefined && !isWorkerCount(override))
    throw new MinahasaError('workers must be a positive safe integer or "auto".');
  const workers = override ?? configuredWorkers;
  if (workers === undefined) return { enabled: false };
  return { enabled: true, workers: workers === 'auto' ? os.availableParallelism() : workers };
}
