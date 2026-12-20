import {
  cleanupRejectedApp,
  type createGenerationLoader,
  type Generation,
} from './app-generation.js';
import { type Minahasa, MinahasaError } from 'minahasa';
import { releaseAppSnapshot } from './import-virtual-host.js';
import type { SourceSnapshot } from './dev-source-snapshot.js';
import { EnvironmentSwitch, type DevEnvironmentSnapshot } from './dev-environment.js';

/** Keep app resources separate from process resources during a reload transaction. */
export class AppReloader {
  private current: Generation | undefined;
  private candidate: Generation | undefined;
  private previous: Generation | undefined;
  private paused = false;
  private previousStopped = false;
  private previousCleanupStarted = false;
  private candidateActive = false;
  private environmentChange:
    { snapshot: DevEnvironmentSnapshot; values: EnvironmentSwitch } | undefined;

  constructor(
    private readonly app: Minahasa,
    private readonly load: ReturnType<typeof createGenerationLoader>,
    initial: Generation,
    private environment?: DevEnvironmentSnapshot,
  ) {
    this.current = initial;
  }

  async prepare(snapshot?: SourceSnapshot, environment?: DevEnvironmentSnapshot): Promise<void> {
    if (this.candidate) throw new MinahasaError('A development reload is already prepared.');
    if (environment) {
      if (!this.environment) throw new MinahasaError('Active development environment is missing.');
      this.environmentChange = {
        snapshot: environment,
        values: new EnvironmentSwitch(this.environment, environment),
      };
      await this.quiesce();
      this.environmentChange.values.useCandidate();
    }
    try {
      this.candidate = await this.load(snapshot, undefined, !!environment);
      this.app.prepareVirtualHosts(this.candidate.manager);
    } catch (error) {
      if (!environment) await this.discard();
      throw error;
    } finally {
      this.environmentChange?.values.usePrevious();
    }
  }

  private async quiesce(): Promise<void> {
    if (this.paused) return;
    this.paused = true;
    this.app.setReloading(true);
    this.previous = this.current;
    this.current = undefined;
    await this.app.pauseRealtime();
    if (this.previous) await this.app.waitForHandlers([...this.previous.manager.list()]);
  }

  async pause(): Promise<void> {
    await this.quiesce();
    if (
      this.environmentChange &&
      this.previous?.definition.onShutdown &&
      !this.previous.definition.onStartup
    ) {
      // A cleanup-only generation cannot restart its resources after a rejected candidate.
      return;
    }
    await this.stopPrevious();
  }

  private async stopPrevious(): Promise<void> {
    if (this.previous) {
      this.previousCleanupStarted = true;
      await this.previous.definition.onShutdown?.();
    }
    this.previousStopped = true;
  }

  async activate(): Promise<void> {
    if (!this.paused || !this.candidate)
      throw new MinahasaError('No paused development reload is prepared.');
    this.environmentChange?.values.useCandidate();
    await this.candidate.definition.onStartup?.();
    await this.app.activateVirtualHosts(this.candidate.manager);
    this.current = this.candidate;
    this.candidateActive = true;
  }

  async retire(): Promise<void> {
    if (this.environmentChange && !this.previousStopped && !this.previousCleanupStarted) {
      this.environmentChange.values.usePrevious();
      try {
        await this.stopPrevious();
      } catch {
        console.error('Error cleaning up retired application after an env reload.');
      } finally {
        this.environmentChange.values.useCandidate();
      }
    }
  }

  resume(): void {
    if (!this.current)
      throw new MinahasaError('No application is available after development reload.');
    this.app.setReloading(false);
  }

  finalize(): void {
    if (this.environmentChange) this.environment = this.environmentChange.snapshot;
    this.environmentChange = undefined;
    if (this.previous && this.previous !== this.current) releaseAppSnapshot(this.previous.snapshot);
    this.previous = undefined;
    this.candidate = undefined;
    this.paused = false;
    this.previousStopped = false;
    this.previousCleanupStarted = false;
    this.candidateActive = false;
  }

  async discard(): Promise<void> {
    try {
      if (this.candidate) {
        this.environmentChange?.values.useCandidate();
        await cleanupRejectedApp(this.candidate.definition, !!this.environmentChange);
      }
    } finally {
      this.environmentChange?.values.usePrevious();
      this.environmentChange = undefined;
      releaseAppSnapshot(this.candidate?.snapshot);
      this.candidate = undefined;
    }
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
    const environmentReload = !!this.environmentChange;
    await this.discard();
    this.candidateActive = false;
    if (
      this.previous &&
      (environmentReload ||
        (this.previousStopped &&
          (!this.previous.definition.onShutdown || this.previous.definition.onStartup)))
    ) {
      try {
        if (this.previousCleanupStarted && this.previous.definition.onShutdown)
          await this.previous.definition.onStartup?.();
        await this.app.activateVirtualHosts(this.previous.manager);
        this.current = this.previous;
      } catch (error) {
        await cleanupRejectedApp(this.previous.definition, environmentReload);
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

  async reload(
    changedFiles: readonly string[],
    signal: AbortSignal,
    environment?: DevEnvironmentSnapshot,
  ): Promise<void> {
    let stage = 'preparation';
    try {
      signal.throwIfAborted();
      await this.prepare(undefined, environment);
      signal.throwIfAborted();
      stage = 'drain and cleanup';
      await this.pause();
      signal.throwIfAborted();
      stage = 'startup';
      await this.activate();
      signal.throwIfAborted();
      if (environment) await this.retire();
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
        if (environment)
          console.error('Failed to restore previous application after an env reload.');
        else console.error('Failed to restore previous application:', recoveryError);
      }
      if (environment)
        throw new MinahasaError(`Development environment reload failed during ${stage}.`);
      throw error;
    }
  }

  async shutdown(signal?: NodeJS.Signals): Promise<void> {
    if (this.candidate && this.candidate !== this.current) await this.discard();
    if (this.candidateActive) await this.retire();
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
