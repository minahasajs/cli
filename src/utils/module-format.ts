import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';

export function moduleFormat(path: string, source: string): 'module' | 'commonjs' | 'json' {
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
