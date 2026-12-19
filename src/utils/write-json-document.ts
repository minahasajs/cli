import { mkdir, mkdtempDisposable, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export async function writeJsonDocument(document: object, path: string): Promise<void> {
  const json = `${JSON.stringify(document, null, 2)}\n`;
  const destination = resolve(path);
  const directory = dirname(destination);
  await mkdir(directory, { recursive: true });
  await using temporaryDirectory = await mkdtempDisposable(join(directory, '.minahasa-spec-'));
  const temporaryFile = join(temporaryDirectory.path, 'document.json');
  await writeFile(temporaryFile, json, 'utf8');
  await rename(temporaryFile, destination);
}
