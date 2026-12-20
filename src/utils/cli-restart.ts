import { spawn } from 'node:child_process';
import { constants } from 'node:os';

const skipUpdate = 'MINAHASA_CLI_SKIP_UPDATE_CHECK';

/** Consume before bootstrap so workers and applications cannot inherit the marker. */
export function consumeUpdateSkip(): boolean {
  const skip = process.env[skipUpdate] === '1';
  delete process.env[skipUpdate];
  return skip;
}

export function onInterrupt(handle: (signal: NodeJS.Signals) => void) {
  const interrupt = () => handle('SIGINT');
  const terminate = () => handle('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  return () => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  };
}

export function signalExitCode(signal: NodeJS.Signals): number {
  return 128 + constants.signals[signal];
}

/** The caller must never dispatch the old command once spawn succeeds. */
export function restartCli(entry: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...process.argv.slice(2)], {
      stdio: 'inherit',
      env: { ...process.env, [skipUpdate]: '1' },
    });
    const cleanup = onInterrupt((signal) => {
      // Windows delivers Ctrl+C to both console processes. child.kill would force exit
      // before dev/start can run their shutdown hooks.
      if (process.platform !== 'win32' || signal !== 'SIGINT') child.kill(signal);
    });
    child.once('error', (error) => {
      cleanup();
      reject(error);
    });
    child.once('exit', (code, signal) => {
      cleanup();
      if (signal && process.platform !== 'win32') process.kill(process.pid, signal);
      resolve(code ?? (signal ? signalExitCode(signal) : 1));
    });
  });
}
