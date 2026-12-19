import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function importFunction<T>(filePath: string): Promise<T | undefined> {
  const moduleUrl = pathToFileURL(resolve(filePath)).href;
  const importedModule: { default?: T } = await import(moduleUrl);

  return importedModule.default;
}
