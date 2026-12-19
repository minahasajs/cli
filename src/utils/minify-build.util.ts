import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { transform } from 'esbuild';

export async function minifyBuild(distDir: string): Promise<void> {
  const files = await readdir(distDir, { recursive: true });

  for (const file of files) {
    const ext = extname(file);
    if (ext !== '.js' && ext !== '.mjs' && ext !== '.cjs') continue;

    const fullPath = join(distDir, file);
    const code = await readFile(fullPath, 'utf8');

    const result = await transform(code, {
      minify: true,
      keepNames: true,
    });

    await writeFile(fullPath, result.code, 'utf8');
  }
}
