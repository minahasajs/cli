import type { MinahasaConfig } from 'minahasa';
import { CliError } from './cli-error.js';

class ProcessLifecycle {
  private startup: Promise<void> | undefined;
  private cleanup: Promise<void> | undefined;

  constructor(
    private readonly label: string,
    private readonly onStartup: () => void | Promise<void>,
    private readonly onShutdown: (signal?: NodeJS.Signals) => void | Promise<void>,
  ) {}

  start(): Promise<void> {
    return (this.startup ??= Promise.resolve().then(this.onStartup));
  }

  shutdown(signal?: NodeJS.Signals): Promise<void> {
    if (!this.startup) return Promise.resolve();
    return (this.cleanup ??= Promise.resolve()
      .then(() => this.onShutdown(signal))
      .catch((error: unknown) => {
        process.exitCode = 1;
        console.error(`${this.label} lifecycle cleanup failed:`, error);
      }));
  }
}

export function createProcessLifecycles(config: MinahasaConfig) {
  for (const key of [
    'onPrimaryStartup',
    'onPrimaryShutdown',
    'onWorkerStartup',
    'onWorkerShutdown',
  ] as const) {
    if (config[key] !== undefined && typeof config[key] !== 'function')
      throw new CliError(`${key} must be a function.`);
  }
  return {
    primary: new ProcessLifecycle(
      'Primary',
      () => config.onPrimaryStartup?.(),
      (signal) => config.onPrimaryShutdown?.(signal),
    ),
    worker: new ProcessLifecycle(
      'Worker',
      () => config.onWorkerStartup?.(),
      (signal) => config.onWorkerShutdown?.(signal),
    ),
  };
}
