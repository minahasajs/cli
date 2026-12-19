import type { Worker } from 'node:cluster';
import type { Readable, Writable } from 'node:stream';
import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { format } from 'node:util';

type Level = 'log' | 'error';
const blockedOutputs = new WeakMap<Writable, Set<Readable>>();

function writeLines(level: Level, prefix: string, values: unknown[]): void {
  for (const line of format(...values).split(/\r?\n/)) console[level](`${prefix} ${line}`);
}

export function logProcess(level: Level, ...values: unknown[]): void {
  writeLines(level, `[process PID ${process.pid}]`, values);
}

export function logPrimary(level: Level, ...values: unknown[]): void {
  writeLines(level, `[primary PID ${process.pid}]`, values);
}

export function workerLabel(worker: Worker): string {
  return `[worker ID ${worker.id} PID ${worker.process.pid ?? 'pending'}]`;
}

export function logWorker(worker: Worker, level: Level, ...values: unknown[]): void {
  writeLines(level, `[primary PID ${process.pid}] ${workerLabel(worker)}`, values);
}

/** Prefix complete lines while preserving UTF-8 and stream backpressure. */
export function forwardWorkerOutput(input: Readable | null, output: Writable, label: string): void {
  if (!input) return;
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const tagged = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      pending += decoder.write(chunk);
      let newline: number;
      while ((newline = pending.indexOf('\n')) !== -1) {
        this.push(`${label} ${pending.slice(0, newline)}\n`);
        pending = pending.slice(newline + 1);
      }
      if (pending.length >= 65_536) {
        this.push(`${label} ${pending}`);
        pending = '';
      }
      callback();
    },
    flush(callback) {
      pending += decoder.end();
      if (pending) this.push(`${label} ${pending}\n`);
      callback();
    },
  });
  input.on('error', (error) => {
    logPrimary('error', label, 'Output stream failed:', error);
    if (!tagged.writableEnded) tagged.end();
  });
  input.once('close', () => {
    if (!tagged.writableEnded) tagged.end();
  });
  tagged.on('error', (error) => logPrimary('error', label, 'Output forwarding failed:', error));
  let blocked = blockedOutputs.get(output);
  if (!blocked) {
    blocked = new Set();
    blockedOutputs.set(output, blocked);
    const waiting = blocked;
    output.on('drain', () => {
      const streams = [...waiting];
      waiting.clear();
      for (const stream of streams) stream.resume();
    });
  }
  const waiting = blocked;
  tagged.on('data', (chunk: Buffer) => {
    if (!output.write(chunk)) {
      waiting.add(tagged);
      tagged.pause();
    }
  });
  tagged.once('end', () => waiting.delete(tagged));
  tagged.once('close', () => waiting.delete(tagged));
  input.pipe(tagged);
}
