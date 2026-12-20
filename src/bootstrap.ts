import { dirname, resolve } from 'node:path';
import type { Minahasa, MinahasaConfig } from 'minahasa';
import { CliError } from './utils/cli-error.js';
import { loadRuntime } from './utils/project-runtime.js';
import { createGenerationLoader, cleanupRejectedApp } from './utils/app-generation.js';
import { releaseAppSnapshot } from './utils/import-virtual-host.js';
import { watchVirtualHosts, type VirtualHostWatcher } from './utils/watch-virtual-host.js';
import { existsSync } from 'node:fs';
import { importFunction } from './utils/import-user-config.js';
import { cli } from './utils/cli.utils.js';
import { resolveClusterMode, type WorkerCount } from './utils/cluster-options.js';
import nodeCluster from 'node:cluster';
import type { ClusterLaunchOptions, ClusterManager } from './cluster-manager.js';
import { createProcessLifecycles } from './utils/process-lifecycle.js';
import { AppReloader } from './utils/app-reloader.js';
import type { SourceSnapshot } from './utils/dev-source-snapshot.js';
import { logProcess } from './utils/cli-logger.js';
import { StartupOutput } from './utils/startup-output.js';
import {
  DevEnvironment,
  applyEnvironment,
  type DevEnvironmentSnapshot,
} from './utils/dev-environment.js';

export type BootstrapOptions = { host?: string; port?: number; workers?: WorkerCount };

export async function bootstrap(
  mode: 'development' | 'production',
  options: BootstrapOptions = {},
  context?: {
    launch?: ClusterLaunchOptions;
    snapshot?: SourceSnapshot | undefined;
    environment?: DevEnvironmentSnapshot | undefined;
    onReloader?: (reloader: AppReloader) => void;
    startupOutput?: StartupOutput;
  },
): Promise<Minahasa | ClusterManager> {
  const worker = nodeCluster.isWorker;
  if (!worker && cli.isInteractive()) cli.clearScreen({ scrollback: true });

  const development = mode === 'development';
  const appRoot = development ? process.cwd() : undefined;
  process.env['NODE_ENV'] = mode;
  if (development) {
    process.env['MINAHASA_DEV'] = 'true';
    delete process.env['MINAHASA_PRODUCTION'];
  } else {
    process.env['MINAHASA_PRODUCTION'] = 'true';
    delete process.env['MINAHASA_DEV'];
    delete process.env['MINAHASA_DEV_WATCH_ROOT_PATH'];
  }
  delete process.env['MINAHASA_LISTEN_PORT'];
  delete process.env['MINAHASA_LISTEN_HOST'];

  const candidates = development
    ? ['./src/minahasa.ts', './app/minahasa.js']
    : ['./.minahasa/minahasa.js'];
  const entryPoint = context?.launch?.entryPoint ?? candidates.find((file) => existsSync(file));
  if (!entryPoint)
    throw new CliError(
      development
        ? `Cannot find entry point file. ${candidates.join(',')}`
        : 'Cannot find built application. Run "minahasa build" first.',
    );

  const runtime = await loadRuntime(entryPoint, context?.snapshot, context?.launch?.core);
  const { Minahasa, minahasaDefaultOptions, envLoader, portChecker, printBanner } = runtime.api;
  const devEnvironment = appRoot && !worker ? new DevEnvironment(appRoot, runtime.core) : undefined;
  const initialEnvironment =
    context?.environment ?? (devEnvironment ? await devEnvironment.read() : undefined);
  if (development && !initialEnvironment)
    throw new CliError('Cluster development environment is missing.');
  const { loadedFiles } = initialEnvironment ?? envLoader({ nodeEnv: mode });
  if (initialEnvironment) applyEnvironment(initialEnvironment.entries);

  const configPath = development
    ? ['minahasa.config.ts', 'minahasa.config.js'].find((file) => existsSync(file))
    : './.minahasa/minahasa.config.js';
  if (!development && !existsSync(configPath!))
    throw new CliError(
      'Built configuration is missing. Run "minahasa build" again to regenerate production output.',
    );

  const imported = configPath ? await importFunction<unknown>(resolve(configPath)) : {};
  const userConfig =
    imported &&
    typeof imported === 'object' &&
    '__esModule' in imported &&
    imported.__esModule === true &&
    'default' in imported
      ? imported.default
      : imported;
  if (typeof userConfig !== 'object' || userConfig === null || Array.isArray(userConfig))
    throw new CliError('Expected a configuration object as the default export.');
  const config = userConfig as MinahasaConfig;
  const lifecycles = createProcessLifecycles(config);

  const cluster = worker
    ? { enabled: false as const }
    : resolveClusterMode(config.cluster, options.workers);

  let port = options.port ?? config.port ?? minahasaDefaultOptions.port;
  const host = options.host ?? config.host ?? minahasaDefaultOptions.host;

  if (!worker) port = await portChecker(port, host);

  process.env['MINAHASA_LISTEN_PORT'] = String(port);
  process.env['MINAHASA_LISTEN_HOST'] = String(host);
  if (development) process.env['MINAHASA_DEV_WATCH_ROOT_PATH'] = dirname(entryPoint);
  if (!worker)
    logProcess(
      'log',
      `Starting ${mode} server at ${host}:${port} (${cluster.enabled ? `cluster, ${cluster.workers} worker(s)` : 'single process'}).`,
    );

  if (cluster.enabled) {
    const { ClusterManager } = await import('./cluster-manager.js');
    try {
      await lifecycles.primary.start();
      return await new ClusterManager(
        { mode, host, port, workers: cluster.workers, entryPoint, core: runtime.core },
        (signal) => lifecycles.primary.shutdown(signal),
        (hosts, boundHost) =>
          printBanner(hosts, port, 'ready', true, loadedFiles, {
            host: boundHost,
            workers: cluster.workers,
          }),
        appRoot,
        devEnvironment && initialEnvironment
          ? { reader: devEnvironment, initial: initialEnvironment }
          : undefined,
      ).start();
    } catch (error) {
      await lifecycles.primary.shutdown();
      throw error;
    }
  }

  const startupOutput = context?.startupOutput ?? new StartupOutput();
  // Before the server exists, defer signals until hooks can be unwound in order.
  let stopSignal: NodeJS.Signals | undefined;
  const requestStop = (signal: NodeJS.Signals) => {
    stopSignal ??= signal;
  };
  const detach = () => {
    process.off('SIGINT', requestStop);
    process.off('SIGTERM', requestStop);
  };
  if (!worker) process.once('SIGINT', requestStop);
  if (!worker) process.once('SIGTERM', requestStop);
  try {
    if (!worker) await lifecycles.primary.start();
    await lifecycles.worker.start();
    const load = createGenerationLoader(entryPoint, runtime);
    const initial = await load(context?.snapshot, (definition) =>
      startupOutput.capture(() => definition.onStartup?.()),
    );
    let app: Minahasa;
    try {
      app = new Minahasa({ ...config, host, port }, initial.manager);
    } catch (error) {
      await cleanupRejectedApp(initial.definition);
      releaseAppSnapshot(initial.snapshot);
      throw error;
    }

    const reloader = new AppReloader(app, load, initial, initialEnvironment);
    const stopWatching = new AbortController();
    let watcher: VirtualHostWatcher | undefined;
    detach();
    app.enableShutdownSignals(() => stopWatching.abort());
    app.on('shutdown', async (signal) => {
      try {
        await watcher?.close();
      } finally {
        try {
          await reloader.shutdown(signal);
        } catch (error) {
          process.exitCode = 1;
          throw error;
        } finally {
          await lifecycles.worker.shutdown(signal);
          await lifecycles.primary.shutdown(signal);
        }
      }
    });

    try {
      if (stopSignal) {
        startupOutput.flush();
        await app.shutdown(stopSignal);
        return app;
      }
      context?.onReloader?.(reloader);
      if (development && !worker)
        watcher = watchVirtualHosts(entryPoint, {
          appRoot,
          signal: stopWatching.signal,
          onReload: async (changedFiles) => {
            const signal = stopWatching.signal;
            const environment = devEnvironment?.changed(changedFiles)
              ? await devEnvironment.read(signal)
              : undefined;
            await reloader.reload(changedFiles, signal, environment);
          },
          onError: (error) => {
            if (!stopWatching.signal.aborted)
              console.error('Failed to reload application:', error.message);
          },
        });

      if (!worker)
        app.on('ready', (port) => {
          const hosts = app.hosts;
          printBanner(hosts, port, 'ready', true, loadedFiles, {
            host: hosts.length ? host : app.boundHost,
          });
          startupOutput.flush();
        });
      await app.listen();
    } catch (error) {
      startupOutput.flush();
      stopWatching.abort();
      await app.shutdown();
      throw error;
    }
    return app;
  } catch (error) {
    startupOutput.flush();
    await lifecycles.worker.shutdown(stopSignal);
    await lifecycles.primary.shutdown(stopSignal);
    throw error;
  } finally {
    detach();
  }
}
