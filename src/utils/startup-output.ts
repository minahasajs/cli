import { AsyncLocalStorage } from 'node:async_hooks';
import type { Writable } from 'node:stream';

/** Capture formatted console output, including calls through previously bound methods. */
export class StartupOutput {
  private readonly writes: { stream: Writable; data: Buffer }[] = [];

  async capture(start: () => void | Promise<void>): Promise<void> {
    const scope = new AsyncLocalStorage<boolean>();
    const intercept = (stream: Writable) => {
      const original = stream.write;
      const own = Object.getOwnPropertyDescriptor(stream, 'write');
      stream.write = function (chunk, encoding?, callback?) {
        if (!scope.getStore()) return Reflect.apply(original, this, arguments) as boolean;
        const data =
          typeof chunk === 'string'
            ? Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8')
            : Buffer.from(chunk);
        writes.push({ stream, data });
        const done = typeof encoding === 'function' ? encoding : callback;
        if (typeof done === 'function') process.nextTick(done);
        return true;
      };
      return () => {
        if (own) Object.defineProperty(stream, 'write', own);
        else Reflect.deleteProperty(stream, 'write');
      };
    };
    const writes = this.writes;
    const restoreOut = intercept(process.stdout);
    const restoreErr = intercept(process.stderr);
    try {
      await scope.run(true, start);
    } finally {
      scope.disable();
      restoreErr();
      restoreOut();
    }
  }

  get pending(): boolean {
    return this.writes.length > 0;
  }

  flush(): void {
    for (const { stream, data } of this.writes.splice(0)) stream.write(data);
  }
}
