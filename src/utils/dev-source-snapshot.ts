import { readdir, readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';
import { compileDevTypeScript } from './compile-dev-typescript.js';
import { MinahasaError } from 'minahasa';

export type SourceSnapshot = {
  root: string;
  files: Record<string, { source: string; format: 'module' | 'commonjs' | 'json' }>;
};

const ignored = new Set([
  'node_modules',
  '.git',
  '.minahasa',
  'dist',
  'build',
  '.turbo',
  'coverage',
]);

async function readSources(root: string, signal?: AbortSignal): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      signal?.throwIfAborted();
      if (ignored.has(entry.name) || entry.isSymbolicLink()) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (/\.(?:[cm]?[jt]s|[jt]sx|json)$/.test(entry.name) && !entry.name.endsWith('.d.ts'))
        result[pathToFileURL(path).href] = await readFile(path, 'utf8');
    }
  }
  await visit(root);
  return result;
}

function format(path: string, source: string): 'module' | 'commonjs' | 'json' {
  const extension = extname(path);
  if (extension === '.json') return 'json';
  if (extension === '.mjs' || extension === '.mts') return 'module';
  if (
    /^\s*(?:import\s+[\w*{'"`]|export\s+)/m.test(source) &&
    !/\b(?:module\.exports|exports\.)\b/.test(source)
  )
    return 'module';
  if (extension === '.cjs' || extension === '.cts') return 'commonjs';
  for (let directory = dirname(path); ; directory = dirname(directory)) {
    const manifest = join(directory, 'package.json');
    if (existsSync(manifest))
      return JSON.parse(readFileSync(manifest, 'utf8')).type === 'module' ? 'module' : 'commonjs';
    if (directory === dirname(directory)) return 'commonjs';
  }
}

/** Read and compile one stable source generation without importing the application. */
export async function captureDevSources(
  entryPoint: string,
  signal?: AbortSignal,
): Promise<SourceSnapshot> {
  const root = dirname(resolve(entryPoint));
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await readSources(root, signal);
    const compiled = /\.[cm]?ts$/.test(entryPoint)
      ? await compileDevTypeScript(process.cwd(), signal)
      : undefined;
    const after = await readSources(root, signal);
    if (
      Object.keys(before).length !== Object.keys(after).length ||
      Object.keys(before).some((key) => before[key] !== after[key])
    )
      continue;
    const files: SourceSnapshot['files'] = {};
    for (const [url, raw] of Object.entries(before)) {
      signal?.throwIfAborted();
      const path = new URL(url).pathname;
      const source =
        compiled?.get(url) ??
        (/\.[cm]?ts$/.test(path)
          ? (
              await transform(raw, {
                loader: 'ts',
                target: 'node24',
                sourcefile: url,
                sourcemap: 'inline',
              })
            ).code
          : raw);
      const kind = format(fileURLToPath(url), source);
      let output = source;
      if (kind === 'module' && /\brequire\s*\(/.test(source)) {
        // Let the parser distinguish free require references from imported or local bindings.
        let binding = '__minahasaRequire';
        while (source.includes(binding)) binding += '_';
        let factory = '__minahasaCreateRequire';
        while (source.includes(factory)) factory += '_';
        output = (
          await transform(source, {
            loader: 'js',
            target: 'node24',
            sourcefile: url,
            sourcemap: 'inline',
            define: { require: binding },
            banner: `import { createRequire as ${factory} } from 'node:module';\nconst ${binding} = ${factory}(import.meta.url);`,
          })
        ).code;
      }
      files[url] = {
        source: output,
        format: kind,
      };
    }
    return { root: pathToFileURL(root + '/').href, files };
  }
  throw new MinahasaError(
    'Source files changed during compilation. Waiting for the next development reload.',
  );
}
