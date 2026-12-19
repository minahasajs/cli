import { createServer } from 'node:http';
import { MinahasaError } from 'minahasa';

function canListenOnHost(port: number, host: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();

    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
        resolve(false);
      } else if (err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT') {
        resolve(true);
      } else {
        reject(err);
      }
    });

    server.once('listening', () => {
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else {
          resolve(true);
        }
      });
    });

    server.listen(port, host);
  });
}

async function isPortAvailable(port: number, host: string): Promise<boolean> {
  const available = await canListenOnHost(port, host);

  if (!available) return false;

  return true;
}

export async function portChecker(
  port: number,
  host: string,
  findFreePort: boolean = false,
): Promise<number> {
  const MAX_PORT = 65535;

  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT)
    throw new MinahasaError(
      `Invalid port number: ${port}. Port must be between 1 and ${MAX_PORT}.`,
    );

  if (!findFreePort) {
    const available = await isPortAvailable(port, host);

    if (!available) throw new MinahasaError(`Port ${port} is already in use.`);

    return port;
  }

  for (let currentPort = port; currentPort <= MAX_PORT; currentPort++) {
    const available = await isPortAvailable(currentPort, host);

    if (available) return currentPort;
  }

  throw new MinahasaError(`No free port available starting from port ${port} to port ${MAX_PORT}.`);
}
