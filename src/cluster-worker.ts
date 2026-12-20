import cluster from 'node:cluster';
import { bootstrap } from './bootstrap.js';
import type { ClusterLaunchOptions } from './cluster-manager.js';
import type { Minahasa } from 'minahasa';
import type { SourceSnapshot } from './utils/dev-source-snapshot.js';
import type { AppReloader } from './utils/app-reloader.js';
import { StartupOutput } from './utils/startup-output.js';
import type { DevEnvironmentSnapshot } from './utils/dev-environment.js';

type WorkerBootstrap = {
  snapshot: SourceSnapshot | undefined;
  environment: DevEnvironmentSnapshot | undefined;
};

async function run(): Promise<void> {
  if (!cluster.isWorker)
    throw new Error('The cluster worker entry point requires a primary process.');
  const serialized = process.env['MINAHASA_CLUSTER_BOOTSTRAP'];
  if (!serialized) throw new Error('Cluster bootstrap options are missing.');
  const options = JSON.parse(serialized) as ClusterLaunchOptions;
  delete process.env['MINAHASA_CLUSTER_BOOTSTRAP'];
  // Losing the primary must not leave an HTTP worker running independently.
  process.once('disconnect', () => process.exit(process.exitCode ?? 0));
  let app: Minahasa | undefined;
  const startupOutput = new StartupOutput();
  let requested = false;
  let requestedSignal: NodeJS.Signals | undefined;
  let shutdown: Promise<void> | undefined;
  let reloader: AppReloader | undefined;
  let queue = Promise.resolve();
  let receiveBootstrap!: (input: WorkerBootstrap) => void;
  const initialBootstrap = new Promise<WorkerBootstrap>((resolve) => {
    receiveBootstrap = resolve;
  });
  const stop = (): void => {
    if (!app || shutdown) return;
    startupOutput.flush();
    app.beginDrain();
    shutdown = queue
      .then(() => app!.shutdown(requestedSignal))
      .catch((error: unknown) => {
        console.error('Cluster worker shutdown failed:', error);
        process.exit(1);
      });
  };
  process.on('message', (message: unknown) => {
    if (message && typeof message === 'object' && 'type' in message) {
      if (message.type === 'minahasa:flush-startup') {
        startupOutput.flush();
        return;
      }
      if (message.type === 'minahasa:bootstrap') {
        receiveBootstrap({
          snapshot: 'snapshot' in message ? (message.snapshot as SourceSnapshot) : undefined,
          environment:
            'environment' in message ? (message.environment as DevEnvironmentSnapshot) : undefined,
        });
        return;
      }
      if (message.type === 'minahasa:reload' && 'id' in message && 'phase' in message) {
        queue = queue
          .then(async () => {
            if (requested || !reloader)
              throw new Error('Worker reload is unavailable during shutdown.');
            switch (message.phase) {
              case 'prepare':
                await reloader.prepare(
                  'snapshot' in message ? (message.snapshot as SourceSnapshot) : undefined,
                  'environment' in message
                    ? (message.environment as DevEnvironmentSnapshot)
                    : undefined,
                );
                break;
              case 'pause':
                await reloader.pause();
                break;
              case 'activate':
                await reloader.activate();
                break;
              case 'retire':
                await reloader.retire();
                break;
              case 'resume':
                reloader.resume();
                break;
              case 'finalize':
                reloader.finalize();
                break;
              case 'rollback':
                await reloader.rollback();
                break;
              case 'discard':
                await reloader.discard();
                break;
              default:
                throw new Error('Unknown worker reload phase.');
            }
            process.send?.({ id: message.id });
          })
          .catch((error: unknown) => {
            process.send?.({
              id: message.id,
              error:
                'redact' in message && message.redact === true
                  ? `Development environment reload failed during ${String(message.phase)}.`
                  : error instanceof Error
                    ? (error.stack ?? error.message)
                    : String(error),
            });
          });
        return;
      }
    }
    if (
      !message ||
      typeof message !== 'object' ||
      !('type' in message) ||
      message.type !== 'minahasa:shutdown'
    )
      return;
    if (!requested) {
      requested = true;
      requestedSignal =
        'signal' in message ? (message.signal as NodeJS.Signals | undefined) : undefined;
    }
    stop();
  });
  process.send?.({ type: 'minahasa:bootstrap' });
  const initial = await initialBootstrap;
  const instance = await bootstrap(
    options.mode,
    { host: options.host, port: options.port },
    {
      ...initial,
      launch: options,
      startupOutput,
      onReloader(value) {
        reloader = value;
      },
    },
  );
  if (!('on' in instance)) throw new Error('A cluster worker must create a Minahasa instance.');
  app = instance;
  app.on('shutdown', () => {
    // Disconnect only after application and worker cleanup listeners finish.
    setImmediate(() => cluster.worker?.disconnect());
  });
  if (requested) stop();
  else {
    const hosts = app.hosts;
    process.send?.({
      type: 'minahasa:ready',
      ...(hosts.length ? { hosts } : { boundHost: app.boundHost }),
      pendingOutput: startupOutput.pending,
    });
  }
}

void run().catch((error: unknown) => {
  console.error('Cluster worker startup failed:', error);
  process.exit(1);
});
