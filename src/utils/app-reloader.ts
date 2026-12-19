import { cleanupRejectedApp, type Generation } from './app-generation.js';
import { type Minahasa, MinahasaError } from 'minahasa';
import { releaseAppSnapshot } from './import-virtual-host.js';
import type { SourceSnapshot } from './dev-source-snapshot.js';

/** Keep app resources separate from process resources during a reload transaction. */
export class AppReloader {
  private current: Generation | undefined;
  private candidate: Generation | undefined;
  private previous: Generation | undefined;
  private paused = false;
  private previousStopped = false;
  private previousCleanupStarted = false;
  private candidateActive = false;

  constructor(
    private readonly app: Minahasa,
    private readonly load: (snapshot?: SourceSnapshot) => Promise<Generation>,
    initial: Generation,
  ) {
    this.current = initial;
  }

  async prepare(snapshot?: SourceSnapshot): Promise<void> {
    if (this.candidate) throw new MinahasaError('A development reload is already prepared.');
    this.candidate = await this.load(snapshot);
    try {
      this.app.prepareVirtualHosts(this.candidate.manager);
    } catch (error) {
      await this.discard();
      throw error;
    }
  }

  async pause(): Promise<void> {
    if (this.paused) return;
    this.paused = true;
    this.app.setReloading(true);
    this.previous = this.current;
    this.current = undefined;
    await this.app.pauseRealtime();
    if (this.previous) {
      await this.app.waitForHandlers([...this.previous.manager.list()]);
      this.previousCleanupStarted = true;
      await this.previous.definition.onShutdown?.();
    }
    this.previousStopped = true;
  }

  async activate(): Promise<void> {
    if (!this.paused || !this.candidate)
      throw new MinahasaError('No paused development reload is prepared.');
    await this.candidate.definition.onStartup?.();
    await this.app.activateVirtualHosts(this.candidate.manager);
    this.current = this.candidate;
    this.candidateActive = true;
  }

  resume(): void {
    if (!this.current)
      throw new MinahasaError('No application is available after development reload.');
    this.app.setReloading(false);
  }

  finalize(): void {
    if (this.previous && this.previous !== this.current) releaseAppSnapshot(this.previous.snapshot);
    this.previous = undefined;
    this.candidate = undefined;
    this.paused = false;
    this.previousStopped = false;
    this.previousCleanupStarted = false;
    this.candidateActive = false;
  }

  async discard(): Promise<void> {
    if (this.candidate) await cleanupRejectedApp(this.candidate.definition);
    releaseAppSnapshot(this.candidate?.snapshot);
    this.candidate = undefined;
  }

  async rollback(): Promise<void> {
    if (!this.paused) {
      await this.discard();
      return;
    }
    this.app.setReloading(true);
    if (this.candidateActive && this.current) {
      await this.app.pauseRealtime();
      await this.app.waitForHandlers([...this.current.manager.list()]);
      this.current = undefined;
    }
    await this.discard();
    this.candidateActive = false;
    if (
      this.previousStopped &&
      this.previous &&
      (!this.previous.definition.onShutdown || this.previous.definition.onStartup)
    ) {
      try {
        if (this.previous.definition.onShutdown) await this.previous.definition.onStartup?.();
        await this.app.activateVirtualHosts(this.previous.manager);
        this.current = this.previous;
      } catch (error) {
        await cleanupRejectedApp(this.previous.definition);
        releaseAppSnapshot(this.previous.snapshot);
        this.previous = undefined;
        this.paused = false;
        throw error;
      }
    }
    if (this.previous !== this.current) releaseAppSnapshot(this.previous?.snapshot);
    this.previous = undefined;
    this.previousStopped = false;
    this.previousCleanupStarted = false;
    this.paused = false;
  }

  async reload(changedFiles: readonly string[], signal: AbortSignal): Promise<void> {
    try {
      signal.throwIfAborted();
      await this.prepare();
      signal.throwIfAborted();
      await this.pause();
      signal.throwIfAborted();
      await this.activate();
      signal.throwIfAborted();
      this.resume();
      this.finalize();
      console.log('Reloaded application:', changedFiles);
    } catch (error) {
      if (signal.aborted) return;
      try {
        await this.rollback();
        this.resume();
        this.finalize();
      } catch (recoveryError) {
        console.error('Failed to restore previous application:', recoveryError);
      }
      throw error;
    }
  }

  async shutdown(signal?: NodeJS.Signals): Promise<void> {
    if (this.candidate && this.candidate !== this.current) await this.discard();
    try {
      const generation = this.current ?? (this.previousCleanupStarted ? undefined : this.previous);
      await generation?.definition.onShutdown?.(signal);
    } finally {
      releaseAppSnapshot(this.current?.snapshot);
      releaseAppSnapshot(this.previous?.snapshot);
      this.current = undefined;
    }
  }
}
