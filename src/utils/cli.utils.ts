import * as readline from 'node:readline';
import { InvalidArgumentError } from 'commander';
import { isWorkerCount, type WorkerCount } from './cluster-options.js';

export function parseWorkers(value: string): WorkerCount {
  if (value === 'auto') return value;
  const workers = Number(value);
  if (!/^\d+$/.test(value) || !isWorkerCount(workers))
    throw new InvalidArgumentError('Workers must be a positive safe integer or "auto".');
  return workers;
}

export function parsePort(value: string): number {
  const port = Number(value);

  if (!/^\d+$/.test(value) || port < 1 || port > 65535)
    throw new InvalidArgumentError('Port must be an integer from 1 to 65535.');

  return port;
}

export const cli = {
  isInteractive: () =>
    Boolean(
      process.stdin.isTTY &&
      process.stdout.isTTY &&
      process.stderr.isTTY &&
      process.env['TERM'] !== 'dumb' &&
      !('CI' in process.env),
    ),
  clearScreen: ({ scrollback = false }: { scrollback?: boolean } = {}) => {
    if (scrollback) {
      process.stdout.write('\x1b[H\x1b[2J\x1b[3J');
      return;
    }

    readline.cursorTo(process.stdout, 0, 0);
    readline.clearScreenDown(process.stdout);
  },
};
