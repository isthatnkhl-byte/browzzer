import type { EffectiveControlMode } from "../../../shared/types";

export interface TabListener {
  readonly name: string;
  hasRelevantStateChanged(prevMode: EffectiveControlMode, nextMode: EffectiveControlMode): boolean;
  up(): Promise<void> | void;
  down(): Promise<void> | void;
  handleStateChange(prevMode: EffectiveControlMode, nextMode: EffectiveControlMode): Promise<void> | void;
}

/**
 * Browzzer `TabListenerService`:
 * Coordinates atomic listener swaps between "agent" mode (recording/interception)
 * and "takeover" / "human" mode (native autofill, passkey, human activity).
 */
export class TabListenerService {
  private readonly listeners: TabListener[] = [];
  private lastKnownMode: EffectiveControlMode = "human";
  private readonly pending = new Set<Promise<void>>();
  private readonly failures = new Map<TabListener, Error>();
  private readonly revisions = new Map<TabListener, number>();
  private stateRevision = 0;
  private preparedMode: EffectiveControlMode | null = null;

  getPreparedMode(): EffectiveControlMode | null {
    return this.preparedMode;
  }

  addListener(listener: TabListener): void {
    this.listeners.push(listener);
    this.dispatch(listener, () => listener.up());
  }

  notifyModeChange(nextMode: EffectiveControlMode): void {
    this.stateRevision += 1;
    const prevMode = this.lastKnownMode;
    this.lastKnownMode = nextMode;
    for (const listener of this.listeners) {
      if (listener.hasRelevantStateChanged(prevMode, nextMode)) {
        this.dispatch(listener, () => listener.handleStateChange(prevMode, nextMode));
      }
    }
  }

  async waitForReady(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all([...this.pending]);
    }
    const firstError = this.failures.values().next().value;
    if (firstError) {
      throw firstError;
    }
  }

  async prepareControlModeTransition(
    expectedMode: "agent" | "takeover",
    targetMode: EffectiveControlMode,
  ): Promise<void> {
    if (targetMode !== expectedMode) {
      throw new Error("Prepared browser interaction state has the wrong control mode");
    }
    await this.recoverFailedListeners();
    await this.waitForReady();

    const prevMode = this.lastKnownMode;
    const baselineRevision = this.stateRevision;
    const affected = this.listeners.filter((l) => l.hasRelevantStateChanged(prevMode, targetMode));
    this.preparedMode = targetMode;

    for (const listener of affected) {
      this.dispatch(listener, () => listener.handleStateChange(prevMode, targetMode));
    }

    try {
      await this.waitForReady();
      if (this.stateRevision !== baselineRevision) {
        throw new Error("Browser interaction state changed during the control transition");
      }
      this.lastKnownMode = targetMode;
    } catch (error) {
      this.preparedMode = null;
      await this.resetListenersToMode(affected, prevMode);
      throw error;
    } finally {
      this.preparedMode = null;
    }
  }

  async cleanup(): Promise<void> {
    this.preparedMode = null;
    for (const listener of this.listeners) {
      this.dispatch(listener, () => listener.down());
    }
    await Promise.allSettled([...this.pending]);
    this.listeners.length = 0;
  }

  private async recoverFailedListeners(): Promise<void> {
    if (this.failures.size === 0) return;
    await this.resetListenersToMode([...this.failures.keys()], this.lastKnownMode);
  }

  private async resetListenersToMode(
    listeners: TabListener[],
    mode: EffectiveControlMode,
  ): Promise<void> {
    for (const listener of listeners) {
      this.dispatch(listener, async () => {
        try {
          await listener.down();
        } finally {
          await listener.up();
          await listener.handleStateChange(mode, mode);
        }
      });
    }
    await this.waitForReady();
  }

  private dispatch(listener: TabListener, fn: () => Promise<void> | void): void {
    const rev = (this.revisions.get(listener) ?? 0) + 1;
    this.revisions.set(listener, rev);

    try {
      const result = fn();
      if (!result) {
        this.failures.delete(listener);
        return;
      }
      const task = result
        .then(() => {
          if (this.revisions.get(listener) === rev) {
            this.failures.delete(listener);
          }
        })
        .catch((err) => {
          if (this.revisions.get(listener) === rev) {
            this.failures.set(
              listener,
              new Error("Browser interaction setup failed. Retry the page.", { cause: err }),
            );
          }
        })
        .finally(() => {
          this.pending.delete(task);
        });
      this.pending.add(task);
    } catch (err) {
      this.failures.set(
        listener,
        new Error("Browser interaction setup failed. Retry the page.", { cause: err }),
      );
    }
  }
}
