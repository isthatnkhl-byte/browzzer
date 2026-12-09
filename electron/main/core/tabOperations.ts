/**
 * Browzzer `TabOperationsGuard` (`agentOperations`):
 * Generation-fenced concurrency barrier preventing in-flight CDP/DOM actions
 * from mutating a tab after control has transitioned to user takeover or app shutdown.
 */
export class TabOperationsGuard {
  private admission: "open" | "held" = "open";
  private generation = 0;
  private activeCount = 0;
  private disposed = false;
  private preparation: Promise<void> | null = null;
  private readonly idleListeners = new Set<() => void>();

  getGeneration(): number {
    return this.generation;
  }

  getAdmission(): "open" | "held" {
    return this.admission;
  }

  getActiveCount(): number {
    return this.activeCount;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  hold(): number {
    if (this.admission !== "held") {
      this.admission = "held";
      this.generation += 1;
    }
    return this.generation;
  }

  resume(): void {
    if (this.disposed) {
      throw new Error("Tab operations guard has been disposed.");
    }
    if (this.admission !== "open") {
      if (this.activeCount !== 0) {
        throw new Error("Tab still has an active browser operation.");
      }
      this.admission = "open";
      this.generation += 1;
    }
  }

  prepare(task: Promise<unknown>): void {
    if (this.disposed) return;
    const wrapped: Promise<void> = task
      .then(() => undefined, () => undefined)
      .finally(() => {
        if (this.preparation === wrapped) {
          this.preparation = null;
        }
      });
    this.preparation = wrapped;
  }

  async run<T>(expectedRevision: number, fn: () => Promise<T>): Promise<T> {
    if (this.preparation) {
      await this.preparation;
    }
    if (this.disposed) {
      throw new Error("Tab operations guard has been disposed.");
    }
    if (this.admission !== "open" || expectedRevision !== this.generation) {
      throw new Error("Tab control changed. Read the page again before continuing.");
    }
    this.activeCount += 1;
    try {
      return await fn();
    } finally {
      this.activeCount -= 1;
      if (this.activeCount === 0) {
        for (const listener of [...this.idleListeners]) {
          listener();
        }
      }
    }
  }

  waitForIdle(timeoutMs = 15_000): Promise<boolean> {
    if (this.activeCount === 0) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const finish = (settled: boolean) => {
        clearTimeout(timer);
        this.idleListeners.delete(onIdle);
        resolve(settled);
      };
      const onIdle = () => finish(true);
      timer = setTimeout(() => finish(false), timeoutMs);
      this.idleListeners.add(onIdle);
    });
  }

  waitUntilIdle(): Promise<void> {
    if (this.activeCount === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const onIdle = () => {
        this.idleListeners.delete(onIdle);
        resolve();
      };
      this.idleListeners.add(onIdle);
    });
  }

  async holdUntilIdle(
    shouldResumeOnStall: () => boolean,
    timeoutMs = 15_000,
    onHold?: () => Promise<void> | void,
  ): Promise<boolean> {
    this.hold();
    try {
      await onHold?.();
      if (await this.waitForIdle(timeoutMs)) {
        return true;
      }
    } catch {
      // Fall through to deferred resume watcher
    }
    void this.waitUntilIdle().then(() => {
      if (!this.disposed && shouldResumeOnStall()) {
        this.resume();
      }
    });
    return false;
  }

  async dispose(timeoutMs = 5_000): Promise<boolean> {
    this.disposed = true;
    this.hold();
    return this.waitForIdle(timeoutMs);
  }
}
