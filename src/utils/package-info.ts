import fs from 'node:fs';
import path from 'node:path';
import packageInfoDirectory from './package-info-directory.cjs';
import { isRecord } from './json.js';

export interface PackageInfo {
  name: string;
  version: string;
  description?: string;
  supportedCliApiVersions?: readonly number[];
}

export function isSupportedCliApiVersions(value: unknown): value is readonly number[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    Array.from(value).every(
      (version) => typeof version === 'number' && Number.isSafeInteger(version) && version > 0,
    ) &&
    new Set(value).size === value.length
  );
}

function readValidPackageJson(pkgPath: string): PackageInfo | null {
  if (!fs.existsSync(pkgPath)) return null;

  try {
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);

    if (typeof parsed !== 'object' || parsed === null) {
      return null;
    }

    const record = parsed as Record<string, unknown>;
    const name = typeof record['name'] === 'string' ? record['name'] : null;
    const version = typeof record['version'] === 'string' ? record['version'] : null;
    const description =
      typeof record['description'] === 'string' ? record['description'] : undefined;

    if (name === null || version === null) {
      return null;
    }

    const info: PackageInfo = { name, version };
    if (description !== undefined) info.description = description;
    const metadata = record['minahasa'];
    const versions = isRecord(metadata) && metadata['supportedCliApiVersions'];
    if (Array.isArray(versions)) info.supportedCliApiVersions = versions;
    return info;
  } catch {
    return null;
  }
}

function findSelfPackage(): { directory: string; info: PackageInfo } | null {
  let currentDir = packageInfoDirectory;

  while (true) {
    const info = readValidPackageJson(path.join(currentDir, 'package.json'));

    if (info !== null) return { directory: currentDir, info };

    const parentDir = path.dirname(currentDir);

    if (parentDir === currentDir) return null;

    currentDir = parentDir;
  }
}

export function getSelfPackageInfo(): PackageInfo | null {
  return findSelfPackage()?.info ?? null;
}

export function getSelfPackageDirectory(): string | undefined {
  return findSelfPackage()?.directory;
}

export function getSelfVersion(fallback = '0.0.0'): string {
  return getSelfPackageInfo()?.version ?? fallback;
}

export function getConsumerPackageInfo(startDir: string = process.cwd()): PackageInfo | null {
  let currentDir = path.resolve(startDir);

  while (true) {
    if (!currentDir.split(path.sep).includes('node_modules')) {
      const info = readValidPackageJson(path.join(currentDir, 'package.json'));
      if (info !== null) {
        return info;
      }
    }

    const parentDir = path.dirname(currentDir);

    if (parentDir === currentDir) break;

    currentDir = parentDir;
  }

  const envVersion = process.env['npm_package_version'];

  if (typeof envVersion === 'string' && envVersion.length > 0)
    return {
      name: process.env['npm_package_name'] ?? 'unknown',
      version: envVersion,
    };

  return null;
}

export function getConsumerVersion(fallback = '0.0.0'): string {
  return getConsumerPackageInfo()?.version ?? fallback;
}
