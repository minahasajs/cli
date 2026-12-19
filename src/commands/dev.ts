import type { Command } from 'commander';
import { bootstrap } from '../bootstrap.js';
import { parsePort, parseWorkers } from '../utils/cli.utils.js';

export function registerDevCommand(program: Command): void {
  program
    .command('dev')
    .description('Run a development server and reload the application on file changes')
    .helpOption('--help', 'Show help')
    .option('-p, --port <number>', 'Set the development listener port', parsePort)
    .option('-h, --host <string>', 'Set the development listener host')
    .option('--workers <count>', 'Request cluster workers (positive integer or auto)', parseWorkers)
    .action(async (options) => {
      await bootstrap('development', options);
    });
}
