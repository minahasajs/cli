import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { MinahasaError } from 'minahasa';
import { findCompiler } from './typescript-compiler.js';

const run = promisify(execFile);
const inlineMap = /\/\/# sourceMappingURL=data:application\/json;base64,([\w+/=]+)\s*$/;

export async function compileDevTypeScript(
  cwd: string,
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, string> | undefined> {
  const config = resolve(cwd, 'tsconfig.json');
  if (!existsSync(config)) return undefined;
  const compiler = findCompiler(cwd);
  if (!compiler) return undefined;

  const output = await mkdtemp(join(tmpdir(), 'minahasa-dev-'));
  try {
    try {
      await run(
        process.execPath,
        [
          compiler,
          '-p',
          config,
          '--outDir',
          output,
          '--rootDir',
          cwd,
          '--pretty',
          'false',
          '--noCheck',
          '--noEmit',
          'false',
          '--noEmitOnError',
          'false',
          '--emitDeclarationOnly',
          'false',
          '--declaration',
          '--declarationDir',
          join(output, 'types'),
          '--sourceMap',
          'false',
          '--inlineSourceMap',
          '--inlineSources',
          '--sourceRoot',
          '',
          '--mapRoot',
          '',
          '--tsBuildInfoFile',
          join(output, 'dev.tsbuildinfo'),
          '--incremental',
        ],
        { cwd, signal },
      );
    } catch (error) {
      const failure = error as Error & { stdout?: string; stderr?: string };
      const detail = failure.stdout?.trim() || failure.stderr?.trim() || failure.message;
      throw new MinahasaError(`Cannot compile TypeScript with ${config}:\n${detail}`, {
        cause: error,
      });
    }

    // Load the emitted code at its original URL so relative imports, package
    // resolution, and import.meta.url keep working after the output is removed.
    const sources = new Map<string, string>();
    for (const file of await readdir(output, { recursive: true })) {
      if (!/\.(?:js|mjs|cjs|jsx)$/.test(file)) continue;
      const emittedFile = join(output, file);
      const code = await readFile(emittedFile, 'utf8');
      const encoded = inlineMap.exec(code)?.[1];
      if (!encoded) continue;
      const map = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as {
        sources: string[];
      };
      const [source] = map.sources;
      if (!source) continue;
      const sourcePath = source.startsWith('file:')
        ? fileURLToPath(source)
        : resolve(dirname(emittedFile), source);
      const sourceUrl = pathToFileURL(sourcePath).href;
      if (sourceUrl.includes('/node_modules/')) continue;
      map.sources = [sourceUrl];
      const updatedMap = Buffer.from(JSON.stringify(map)).toString('base64');
      sources.set(sourceUrl, code.replace(encoded, updatedMap));
    }
    return sources;
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}
