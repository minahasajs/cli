import { statSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import type { ProjectCore, ProjectCoreRuntime } from './project-core.js';
import { loadCoreApi } from './project-runtime.js';
import { environmentKey, reservedDevKeys, type DevEnvironmentSnapshot } from './dev-environment.js';

function read(cwd: string, { envLoader }: ProjectCoreRuntime): DevEnvironmentSnapshot {
  // Core ignores stat errors. Treat inaccessible files as a failed reload.
  for (const file of ['.env.development.local', '.env.local', '.env.development', '.env']) {
    try {
      statSync(join(cwd, file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  const inherited = { ...process.env };
  const protectedValues = new Map(
    Object.entries(inherited).map(([key, value]) => [environmentKey(key), value]),
  );
  for (const key of reservedDevKeys) {
    if (!protectedValues.has(environmentKey(key))) {
      inherited[key] = '';
      protectedValues.set(environmentKey(key), '');
    }
  }
  const aliases: NodeJS.ProcessEnv = Object.create(null);
  for (let attempt = 0; attempt < 3; attempt++) {
    // The worker's native environment is case-sensitive on Windows. On a retry,
    // expose the exact spellings the core loader must skip before expanding references.
    const local: NodeJS.ProcessEnv = Object.assign(Object.create(null), inherited, aliases);
    process.env = new Proxy(local, {
      get(target, key, receiver) {
        return typeof key === 'string' && !Object.hasOwn(target, key)
          ? protectedValues.get(environmentKey(key))
          : Reflect.get(target, key, receiver);
      },
    });
    const { loadedFiles } = envLoader({ cwd, nodeEnv: 'development' });
    const entries = new Map<string, readonly [string, string]>();
    let retry = false;
    for (const [key, value] of Object.entries(local)) {
      if (Object.hasOwn(inherited, key) || Object.hasOwn(aliases, key) || value === undefined)
        continue;
      const normalized = environmentKey(key);
      if (protectedValues.has(normalized)) {
        aliases[key] = protectedValues.get(normalized);
        retry = true;
      } else if (!key.includes('\0')) entries.set(normalized, [key, value.split('\0', 1)[0]!]);
    }
    if (!retry) return { entries: [...entries.values()], loadedFiles };
  }
  throw new Error('Environment files changed while resolving protected keys.');
}

if (parentPort) {
  try {
    const { root, core } = workerData as { root: string; core: ProjectCore };
    parentPort.postMessage(read(root, await loadCoreApi(core)));
  } catch {
    parentPort.postMessage(null);
  }
}
