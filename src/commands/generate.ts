import type { Command } from 'commander';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { Application, OpenapiDocument, JSONValue } from 'minahasa';
import { CliError } from '../utils/cli-error.js';
import { loadRuntime } from '../utils/project-runtime.js';
import { isRecord } from '../utils/json.js';
import { writeJsonDocument } from '../utils/write-json-document.js';
import { createGenerationLoader } from '../utils/app-generation.js';

type Format = 'openapi' | 'asyncapi';
const labels = { openapi: 'OpenAPI', asyncapi: 'AsyncAPI' };

function getOutputDirectory(entryPath: string, format: Format): string {
  let directory = dirname(entryPath);
  while (true) {
    const parent = dirname(directory);
    if (basename(directory) === '.minahasa') return join(parent, format);
    if (parent === directory) return resolve(format);
    directory = parent;
  }
}

function getFileStem(application: Application): string {
  const host = application.hostMetadata;
  if (!host) return 'default';
  const prefix = host.isDefault ? 'default' : 'host';
  const hostname = host.isDefault ? host.configuredHostname : host.hosts[0];
  if (hostname === undefined) return prefix;

  const encoded = encodeURIComponent(hostname.toWellFormed())
    .replaceAll('*', '%2A')
    .replaceAll('~', '%7E');
  return `${prefix}-${encoded.slice(0, 200)}`;
}

function getFilenames(hosts: readonly Application[]): Map<Application, string> {
  const counts = new Map<string, number>();
  const names = new Map<Application, string>();
  for (const host of hosts) {
    if (!host.isRunning || !(host.hasSpecification('openapi') || host.hasSpecification('asyncapi')))
      continue;
    const stem = getFileStem(host);
    const count = (counts.get(stem) ?? 0) + 1;
    counts.set(stem, count);
    names.set(host, `${stem}${count === 1 ? '' : `~${count}`}.json`);
  }
  return names;
}

function addAsyncapiCompanion(document: OpenapiDocument, filename: string): void {
  for (const path of Object.values(document.paths)) {
    for (const operation of [path.get, path.post, path.options]) {
      const link = operation?.['x-asyncapi'];
      if (
        operation &&
        isRecord(link) &&
        typeof link['endpoint'] === 'string' &&
        Array.isArray(link['channels'])
      )
        operation['x-asyncapi'] = {
          ...(link as Record<string, JSONValue>),
          file: `../asyncapi/${encodeURIComponent(filename)}`,
        };
    }
  }
}

async function generateSpecifications(format: Format): Promise<void> {
  const candidates = ['./app/minahasa.js', './.minahasa/minahasa.js'];
  const entry = candidates.find((candidate) => existsSync(candidate));
  if (!entry)
    throw new CliError('Cannot find entry point file. ./.minahasa/minahasa.js,./app/minahasa.js');

  const entryPath = resolve(entry);
  const runtime = await loadRuntime(entryPath);
  const { Minahasa } = runtime.api;
  const { definition, manager } = await createGenerationLoader(entry, runtime)(
    undefined,
    async (app) => app.onStartup?.(),
  );
  try {
    const app = new Minahasa({ trustProxy: true }, manager);
    app.prepareVirtualHosts(manager);
    const filenames = getFilenames(manager.list());
    const directory = getOutputDirectory(entryPath, format);
    const documents =
      format === 'asyncapi' ? app.generateAsyncapiDocuments() : app.generateOpenapiDocuments();
    if (!documents.length) throw new Error(`No active application has ${labels[format]} enabled.`);

    const outputs = documents.map(({ host, document }) => {
      const filename = filenames.get(host)!;
      if ('openapi' in document && host.hasSpecification('asyncapi')) {
        document = structuredClone(document);
        addAsyncapiCompanion(document, filename);
      }
      return { document, destination: join(directory, filename) };
    });
    for (const { document, destination } of outputs) {
      await writeJsonDocument(document, destination);
      console.log(`Generated ${destination}`);
    }
  } catch (error) {
    try {
      await definition.onShutdown?.();
    } catch (cleanupError) {
      console.error(`Error cleaning up after ${labels[format]} generation failed:`, cleanupError);
    }
    throw error;
  }
  await definition.onShutdown?.();
}

export function registerGenerateCommand(program: Command): void {
  const generate = program
    .command('generate')
    .description('Generate project files')
    .addHelpText('after', '\nExamples: minahasa generate openapi, minahasa generate asyncapi');

  for (const format of ['openapi', 'asyncapi'] as const) {
    generate
      .command(format)
      .description(`Generate ${labels[format]} documents for active applications`)
      .action(() => generateSpecifications(format));
  }
}
