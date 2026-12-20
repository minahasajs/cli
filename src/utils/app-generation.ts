import type { AppDefinition, IApplicationManager } from 'minahasa';
import { CliError, isCliError } from './cli-error.js';

import type { ProjectRuntime } from './project-runtime.js';
import type { SourceSnapshot } from './dev-source-snapshot.js';
import { createAppLoader, releaseAppSnapshot } from './import-virtual-host.js';

export type Generation = {
  definition: AppDefinition;
  manager: IApplicationManager;
  snapshot: SourceSnapshot | undefined;
};

export async function cleanupRejectedApp(definition: AppDefinition, redact = false): Promise<void> {
  try {
    await definition.onShutdown?.();
  } catch (error) {
    if (redact) console.error('Error cleaning up rejected application.');
    else console.error('Error cleaning up rejected application:', error);
  }
}

function createManager(definition: AppDefinition, api: ProjectRuntime['api']): IApplicationManager {
  if (definition.app) return new api.SingleApplicationManager(definition.app);
  const hosts = Object.values(definition.vhosts);
  return hosts[0]![api.applicationProviderKey].createManager(hosts);
}

export function createGenerationLoader(entry: string, runtime: ProjectRuntime) {
  const load = createAppLoader(entry, runtime);
  return async (
    snapshot?: SourceSnapshot,
    start?: (definition: AppDefinition) => Promise<void>,
    redact = false,
  ): Promise<Generation> => {
    let definition: AppDefinition | undefined;
    try {
      definition = await load(snapshot);
      if (!definition) throw new CliError('Export { app } or { vhosts } from the entry file.');
      // Reload prepares the manager first and defers startup until the old app has drained.
      if (start) {
        await start(definition);
        runtime.api.defineApp(definition);
      }
      return { definition, manager: createManager(definition, runtime.api), snapshot };
    } catch (error) {
      if (definition) await cleanupRejectedApp(definition, redact);
      releaseAppSnapshot(snapshot);
      // Preserve user exceptions and their original source-mapped stacks.
      if (isCliError(error))
        throw new CliError(`Cannot load ${entry}: ${error.message}`, { cause: error });
      throw error;
    }
  };
}
