import cluster, { type Worker } from 'node:cluster';
import { fileURLToPath } from 'node:url';
import type { HostList } from 'minahasa';
import type { ProjectCore } from './utils/project-core.js';
import { CliError } from './utils/cli-error.js';
import { captureDevSources, type SourceSnapshot } from './utils/dev-source-snapshot.js';
import { watchVirtualHosts, type VirtualHostWatcher } from './utils/watch-virtual-host.js';
import { randomUUID } from 'node:crypto';
import { forwardWorkerOutput, logPrimary, logWorker, workerLabel } from './utils/cli-logger.js';
import {
  environmentKey,
  type DevEnvironment,
  type DevEnvironmentSnapshot,
} from './utils/dev-environment.js';

const MAX_RESTARTS = 5;
const RESTART_WINDOW_MS = 60_000;
const RESTART_DELAY_MS = 250;
const STARTUP_TIMEOUT_MS = 30_000;
const SHUTDOWN_TIMEOUT_MS = 30_000;

export type ClusterLaunchOptions = {
  entryPoint: string;
  core: ProjectCore;
  mode: 'development' | 'production';
  host: string;
  port: number;
  workers: number;
};

type WorkerSlot = {
  worker?: Worker;
  ready: boolean;
  pendingOutput?: boolean;
  restarts: number[];
  timer?: ReturnType<typeof setTimeout>;
  hosts?: HostList;
};

type ReloadCommand = {
  snapshot?: SourceSnapshot;
  environment?: DevEnvironmentSnapshot | undefined;
  redact?: boolean;
};

/** Own worker creation and bounded recovery for one CLI invocation. */
export class ClusterManager {
  private readonly slots: WorkerSlot[] = [];
  private snapshot: SourceSnapshot | undefined;
  private environment: DevEnvironmentSnapshot | undefined;
  private watcher: VirtualHostWatcher | undefined;
  private readonly abort = new AbortController();
  private readonly pendingCommands = new Set<() => void>();
  private reloading: Promise<void> | undefined;
  private queuedFiles: Set<string> | undefined;
  private shutdownSignal: NodeJS.Signals | undefined;
  private stopping = false;
  private ready = false;
  private failure: Error | undefined;
  private shutdownPromise: Promise<void> | undefined;
  private settleReady!: () => void;
  private rejectReady!: (error: Error) => void;
  private readonly onSignal = (signal: NodeJS.Signals) => {
    void this.shutdown(signal).catch((error: unknown) => {
      process.exitCode = 1;
      logPrimary('error', 'Cluster shutdown failed:', error);
    });
  };

  constructor(
    private readonly options: ClusterLaunchOptions,
    private readonly onShutdown?: (signal?: NodeJS.Signals) => Promise<void>,
    private readonly onReady?: (hosts: HostList | undefined, host: string) => void,
    private readonly appRoot?: string,
    private readonly devEnvironment?: { reader: DevEnvironment; initial: DevEnvironmentSnapshot },
  ) {
    this.environment = devEnvironment?.initial;
  }

  async start(): Promise<this> {
    if (!cluster.isPrimary) throw new CliError('Only the primary can start a cluster manager.');
    cluster.setupPrimary({
      exec: fileURLToPath(new URL('./cluster-worker.js', import.meta.url)),
      args: [],
      windowsHide: true,
      silent: true,
    });
    const ready = new Promise<void>((resolve, reject) => {
      this.settleReady = resolve;
      this.rejectReady = reject;
    });
    process.on('SIGINT', this.onSignal);
    process.on('SIGTERM', this.onSignal);
    try {
      if (this.options.mode === 'development') {
        this.watcher = watchVirtualHosts(this.options.entryPoint, {
          appRoot: this.appRoot,
          signal: this.abort.signal,
          onReload: (files) => {
            if (!this.ready || !this.servingWorkersReady()) {
              this.queuedFiles ??= new Set();
              for (const file of files) this.queuedFiles.add(file);
              return;
            }
            return this.reload(files);
          },
          onError: (error) => logPrimary('error', 'Failed to reload cluster:', error.message),
        });
        this.snapshot = await captureDevSources(this.options.entryPoint, this.abort.signal);
      }
      for (let index = 0; index < this.options.workers; index++) {
        const slot: WorkerSlot = { ready: false, restarts: [] };
        this.slots.push(slot);
        this.launch(slot);
      }
    } catch (error) {
      if (!this.stopping) this.fail(error instanceof Error ? error : new Error(String(error)));
    }
    await ready;
    return this;
  }

  private launch(slot: WorkerSlot): void {
    if (this.stopping) return;
    const options: NodeJS.ProcessEnv = { MINAHASA_CLUSTER_BOOTSTRAP: JSON.stringify(this.options) };
    if (this.devEnvironment) {
      // The primary keeps its startup environment for process hooks. Strip its
      // file-owned keys from the fork so a deleted key cannot reappear in a replacement.
      const inherited = new Set(
        this.devEnvironment.initial.entries.map(([key]) => environmentKey(key)),
      );
      for (const key of Object.keys(process.env)) {
        if (inherited.has(environmentKey(key))) options[key] = undefined;
      }
    }
    const worker = cluster.fork(options);
    slot.worker = worker;
    slot.ready = false;
    forwardWorkerOutput(worker.process.stdout, process.stdout, workerLabel(worker));
    forwardWorkerOutput(worker.process.stderr, process.stderr, workerLabel(worker));
    logPrimary('log', `Cluster worker ${worker.id} started (PID ${worker.process.pid}).`);
    slot.timer = setTimeout(() => {
      logWorker(worker, 'error', `Did not become ready within ${STARTUP_TIMEOUT_MS} ms.`);
      // Kill the process directly so this failure remains eligible for replacement.
      worker.process.kill('SIGKILL');
    }, STARTUP_TIMEOUT_MS);
    worker.on('message', (message: unknown) => {
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        message.type === 'minahasa:bootstrap'
      ) {
        worker.send(
          { type: 'minahasa:bootstrap', snapshot: this.snapshot, environment: this.environment },
          (error: Error | null) => {
            if (error && !worker.isDead()) worker.process.kill('SIGKILL');
          },
        );
        if (this.stopping)
          worker.send({ type: 'minahasa:shutdown', signal: this.shutdownSignal }, () => {});
        return;
      }
      if (
        this.stopping ||
        slot.ready ||
        !message ||
        typeof message !== 'object' ||
        !('type' in message) ||
        message.type !== 'minahasa:ready'
      )
        return;
      clearTimeout(slot.timer);
      slot.ready = true;
      slot.pendingOutput = 'pendingOutput' in message && message.pendingOutput === true;
      if ('hosts' in message) slot.hosts = message.hosts as HostList;
      logWorker(worker, 'log', 'Worker startup completed.');
      if (this.slots.length === this.options.workers && this.slots.every((entry) => entry.ready)) {
        const initial = !this.ready;
        this.ready = true;
        if (initial && this.onReady) {
          const host =
            'boundHost' in message && typeof message.boundHost === 'string'
              ? message.boundHost
              : this.options.host;
          this.onReady(this.slots[0]?.hosts, host);
        } else if (initial)
          logPrimary(
            'log',
            `Cluster ready with ${this.options.workers} worker(s) on ${this.options.host}:${this.options.port}.`,
          );
        else logPrimary('log', `Cluster capacity restored to ${this.options.workers} worker(s).`);
        this.settleReady();
      }
      if (this.ready) {
        for (const entry of this.slots) {
          if (!entry.pendingOutput || !entry.worker?.isConnected()) continue;
          entry.pendingOutput = false;
          entry.worker.send({ type: 'minahasa:flush-startup' }, (error: Error | null) => {
            if (error) logPrimary('error', 'Could not release worker startup output:', error);
          });
        }
      }
      if (this.ready && this.queuedFiles && this.servingWorkersReady()) {
        const files = [...this.queuedFiles];
        this.queuedFiles = undefined;
        void this.watcher?.reload(files);
      }
    });
    worker.on('error', (error) => {
      logWorker(worker, 'error', 'Worker error:', error);
      if (worker.process.pid === undefined) {
        this.fail(error);
        return;
      }
      if (!worker.isDead()) worker.process.kill('SIGKILL');
    });
    worker.once('exit', (code, signal) => {
      clearTimeout(slot.timer);
      slot.ready = false;
      if (this.stopping) return;
      logPrimary(
        'log',
        `Cluster status: ${worker.exitedAfterDisconnect ? 'Reduced capacity' : 'Recovering'} (${this.slots.filter((entry) => entry.ready).length}/${this.options.workers} workers ready).`,
      );
      if (worker.exitedAfterDisconnect) {
        logWorker(worker, 'log', 'Stopped intentionally and will not be restarted.');
        if (!this.ready)
          this.fail(
            new CliError('A cluster worker stopped intentionally before startup completed.'),
          );
        return;
      }
      const now = Date.now();
      slot.restarts = slot.restarts.filter((time) => now - time < RESTART_WINDOW_MS);
      logWorker(worker, 'error', `Exited (code ${code}, signal ${signal}).`);
      if (slot.restarts.length >= MAX_RESTARTS) {
        this.fail(
          new CliError(
            `Cluster worker restart limit reached (${MAX_RESTARTS} replacements in ${RESTART_WINDOW_MS} ms).`,
          ),
        );
        return;
      }
      slot.restarts.push(now);
      logWorker(
        worker,
        'log',
        `Scheduling replacement in ${RESTART_DELAY_MS} ms (${slot.restarts.length}/${MAX_RESTARTS} within the restart window).`,
      );
      slot.timer = setTimeout(() => {
        const replace = () => {
          try {
            this.launch(slot);
          } catch (error) {
            this.fail(error instanceof Error ? error : new Error(String(error)));
          }
        };
        if (this.reloading) void this.reloading.finally(replace);
        else replace();
      }, RESTART_DELAY_MS);
    });
  }

  private servingWorkersReady(): boolean {
    return this.slots.every(
      (slot) => slot.ready || (slot.worker?.isDead() && slot.worker.exitedAfterDisconnect),
    );
  }

  private command(worker: Worker, phase: string, payload?: ReloadCommand): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const id = randomUUID();
      const finish = (error?: Error) => {
        clearTimeout(timer);
        worker.off('message', onMessage);
        worker.off('exit', onExit);
        this.pendingCommands.delete(onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onMessage = (message: unknown) => {
        if (!message || typeof message !== 'object' || !('id' in message) || message.id !== id)
          return;
        if ('error' in message)
          finish(new CliError(`${workerLabel(worker)} ${String(message.error)}`));
        else {
          if (phase === 'activate') logWorker(worker, 'log', 'Reload activation completed.');
          if (phase === 'rollback') logWorker(worker, 'log', 'Previous application restored.');
          finish();
        }
      };
      const onExit = () => finish(new CliError(`${workerLabel(worker)} Exited during reload.`));
      const onAbort = () => finish(new CliError('Cluster reload was stopped.'));
      const timer = setTimeout(() => {
        finish(new CliError(`${workerLabel(worker)} reload ${phase} timed out.`));
        if (!worker.isDead()) worker.process.kill('SIGKILL');
      }, STARTUP_TIMEOUT_MS);
      worker.on('message', onMessage);
      worker.once('exit', onExit);
      this.pendingCommands.add(onAbort);
      if (this.abort.signal.aborted) {
        onAbort();
        return;
      }
      try {
        worker.send({ type: 'minahasa:reload', id, phase, ...payload }, (error: Error | null) => {
          if (error) finish(error);
        });
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private async phase(phase: string, payload?: ReloadCommand, recover = false): Promise<void> {
    const workers = this.slots
      .map((slot) => slot.worker)
      .filter((worker): worker is Worker => !!worker && !worker.isDead());
    const result = await Promise.allSettled(
      workers.map((worker) =>
        this.command(worker, phase, payload).catch((error: unknown) => {
          if (!recover) throw error;
          if (!this.stopping && !worker.isDead()) {
            logWorker(
              worker,
              'error',
              `Could not ${phase} after env reload failure. Replacing worker.`,
            );
            worker.process.kill('SIGKILL');
          }
        }),
      ),
    );
    const failure = result.find((entry) => entry.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }

  private reload(files: readonly string[]): Promise<void> {
    if (this.reloading) return this.reloading;
    this.reloading = (async () => {
      if (this.stopping || this.options.mode !== 'development') return;
      const previous = this.snapshot;
      const envReload = this.devEnvironment?.reader.changed(files) === true;
      const phaseOptions = envReload ? { redact: true } : undefined;
      let paused = false,
        committed = false;
      try {
        const environment = envReload
          ? await this.devEnvironment!.reader.read(this.abort.signal)
          : undefined;
        const snapshot = await captureDevSources(this.options.entryPoint, this.abort.signal);
        if (this.stopping) return;
        logPrimary('log', 'Reloading cluster workers.');
        // Env preparation gates and drains each worker before it imports the candidate.
        paused = envReload;
        await this.phase('prepare', { snapshot, environment, ...phaseOptions });
        paused = true;
        await this.phase('pause', phaseOptions);
        await this.phase('activate', phaseOptions);
        this.snapshot = snapshot;
        if (environment) this.environment = environment;
        committed = true;
        if (envReload) await this.phase('retire', phaseOptions);
        await this.phase('resume', phaseOptions);
        await this.phase('finalize', phaseOptions);
        logPrimary('log', 'Reloaded all cluster workers.');
      } catch (error) {
        if (this.stopping) return;
        try {
          if (committed) {
            await this.phase('resume', phaseOptions, envReload);
            await this.phase('finalize', phaseOptions, envReload);
          } else if (paused) {
            this.snapshot = previous;
            await this.phase('rollback', phaseOptions, envReload);
            await this.phase('resume', phaseOptions, envReload);
            await this.phase('finalize', phaseOptions, envReload);
          } else await this.phase('discard');
        } catch (recoveryError) {
          logPrimary('error', 'Failed to restore cluster workers:', recoveryError);
        }
        logPrimary('error', 'Failed to reload cluster:', error);
      }
    })().finally(() => {
      this.reloading = undefined;
    });
    return this.reloading;
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    logPrimary('error', 'Cluster failed:', error.message);
    process.exitCode = 1;
    // Wait for remaining workers to exit before reporting startup failure.
    void this.shutdown().then(
      () => this.rejectReady(error),
      (cleanupError: unknown) => {
        logPrimary('error', 'Cluster shutdown failed:', cleanupError);
        this.rejectReady(error);
      },
    );
  }

  private stopWorker(worker: Worker, signal?: NodeJS.Signals): Promise<void> {
    return new Promise<void>((resolve) => {
      let forced = false;
      const forceStop = (reason: string): void => {
        if (worker.isDead() || forced) return;
        forced = true;
        process.exitCode = 1;
        logWorker(worker, 'error', `${reason}; terminating it.`);
        worker.kill('SIGKILL');
      };
      const timer = setTimeout(
        () => forceStop(`shutdown exceeded ${SHUTDOWN_TIMEOUT_MS} ms`),
        SHUTDOWN_TIMEOUT_MS,
      );
      worker.once('exit', (code, exitSignal) => {
        clearTimeout(timer);
        logWorker(worker, 'log', `Worker shutdown exited (code ${code}, signal ${exitSignal}).`);
        if (!forced && (code !== 0 || exitSignal)) {
          process.exitCode = 1;
          logWorker(
            worker,
            'error',
            `Worker failed during shutdown (code ${code}, signal ${exitSignal}).`,
          );
        }
        resolve();
      });
      if (worker.isConnected()) {
        logWorker(worker, 'log', 'Requesting worker shutdown.');
        try {
          worker.send({ type: 'minahasa:shutdown', signal }, (error: Error | null) => {
            if (error) forceStop(`could not receive the shutdown request: ${error.message}`);
          });
        } catch (error) {
          forceStop(`could not receive the shutdown request: ${String(error)}`);
        }
      }
    });
  }

  private cleanupPrimary(signal?: NodeJS.Signals): Promise<void> {
    if (!this.onShutdown) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        process.exitCode = 1;
        const error = new CliError(
          `Primary cleanup exceeded ${SHUTDOWN_TIMEOUT_MS} ms; terminating the primary.`,
        );
        logPrimary('error', error.message);
        reject(error);
        process.exit(1);
      }, SHUTDOWN_TIMEOUT_MS);
      Promise.resolve()
        .then(() => this.onShutdown?.(signal))
        .then(
          () => {
            clearTimeout(timer);
            resolve();
          },
          (error: unknown) => {
            clearTimeout(timer);
            reject(error);
          },
        );
    });
  }

  /** Drain workers and release primary resources without scheduling replacements. */
  shutdown(signal?: NodeJS.Signals): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.stopping = true;
    logPrimary('log', `Cluster shutdown started${signal ? ` (${signal})` : ''}.`);
    this.shutdownSignal = signal;
    this.abort.abort();
    for (const abort of this.pendingCommands) abort();
    this.shutdownPromise = Promise.all([
      this.watcher?.close(),
      ...this.slots.map((slot) => {
        clearTimeout(slot.timer);
        const worker = slot.worker;
        if (!worker || worker.process.pid === undefined || worker.isDead())
          return Promise.resolve();
        return this.stopWorker(worker, signal);
      }),
    ])
      .then(async () => {
        await this.cleanupPrimary(signal);
        logPrimary('log', `Cluster shutdown completed with status ${process.exitCode ?? 0}.`);
        if (!this.failure) this.settleReady();
      })
      .finally(() => {
        process.off('SIGINT', this.onSignal);
        process.off('SIGTERM', this.onSignal);
      });
    return this.shutdownPromise;
  }
}
