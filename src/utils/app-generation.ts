import {
  applicationProviderKey,
  MinahasaError,
  SingleApplicationManager,
  type IApplicationManager,
  defineApp,
  type AppDefinition,
} from 'minahasa';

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

function createManager(definition: AppDefinition): IApplicationManager {
  if (definition.app) return new SingleApplicationManager(definition.app);
  const hosts = Object.values(definition.vhosts);
  return hosts[0]![applicationProviderKey].createManager(hosts);
}

export function createGenerationLoader(entry: string) {
  const load = createAppLoader(entry);
  return async (
    snapshot?: SourceSnapshot,
    start?: (definition: AppDefinition) => Promise<void>,
    redact = false,
  ): Promise<Generation> => {
    let definition: AppDefinition | undefined;
    try {
      definition = await load(snapshot);
      if (!definition) throw new MinahasaError('Export { app } or { vhosts } from the entry file.');
      // Reload prepares the manager first and defers startup until the old app has drained.
      if (start) {
        await start(definition);
        defineApp(definition);
      }
      return { definition, manager: createManager(definition), snapshot };
    } catch (error) {
      if (definition) await cleanupRejectedApp(definition, redact);
      releaseAppSnapshot(snapshot);
      // Preserve user exceptions and their original source-mapped stacks.
      if (error instanceof Error && error.name === 'MinahasaError')
        throw new MinahasaError(`Cannot load ${entry}: ${error.message}`, { cause: error });
      throw error;
    }
  };
}
