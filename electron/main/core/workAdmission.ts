import type {
  WorkAdmissionMetrics,
  WorkAdmissionPort,
  WorkEnterOptions,
  WorkLane,
} from "../ports";

export interface WorkAdmissionUnavailableError extends Error {
  statusCode: number;
}

const createUnavailableError = (): WorkAdmissionUnavailableError =>
  Object.assign(new Error("Work admission is paused."), { statusCode: 503 });

/**
 * Priority-lane, AbortSignal-aware admission controller:
 * supports independent lane pausing (`interactive` vs `background` vs `maintenance`),
 * cascading shutdown aborts into active tasks, and live admission telemetry.
 */
export function createWorkAdmission(): WorkAdmissionPort {
  const allLanes: WorkLane[] = ["interactive", "background", "maintenance"];
  const pausedLanes = new Set<WorkLane>();
  const byLane: Record<WorkLane, number> = {
    interactive: 0,
    background: 0,
    maintenance: 0,
  };
  let closed = false;
  let pending = 0;
  let completed = 0;
  let rejected = 0;
  const listeners = new Set<() => void>();
  const activeControllers = new Set<AbortController>();

  function notifyIfIdle() {
    if (pending === 0) {
      for (const listener of [...listeners]) {
        listener();
      }
    }
  }

  function isPausedAll(): boolean {
    return allLanes.every((l) => pausedLanes.has(l));
  }

  function enterInternal(options?: WorkEnterOptions): {
    release: () => void;
    controller: AbortController;
  } | undefined {
    const lane: WorkLane = options?.lane ?? "interactive";
    if (closed || pausedLanes.has(lane) || options?.signal?.aborted) {
      rejected += 1;
      return undefined;
    }

    const controller = new AbortController();
    const onExternalAbort = () => {
      controller.abort(options?.signal?.reason);
    };
    options?.signal?.addEventListener("abort", onExternalAbort, { once: true });

    activeControllers.add(controller);
    pending += 1;
    byLane[lane] += 1;
    let released = false;

    const release = () => {
      if (released) return;
      released = true;
      options?.signal?.removeEventListener("abort", onExternalAbort);
      activeControllers.delete(controller);
      pending = Math.max(0, pending - 1);
      byLane[lane] = Math.max(0, byLane[lane] - 1);
      completed += 1;
      notifyIfIdle();
    };

    return { release, controller };
  }

  function enter(options?: WorkEnterOptions): (() => void) | undefined {
    return enterInternal(options)?.release;
  }

  function pause(lane?: WorkLane): void {
    if (lane) {
      pausedLanes.add(lane);
      return;
    }
    for (const l of allLanes) pausedLanes.add(l);
  }

  function run<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    options?: WorkEnterOptions,
  ): Promise<T> | undefined {
    const slot = enterInternal(options);
    if (!slot) return undefined;
    return Promise.resolve()
      .then(() => operation(slot.controller.signal))
      .finally(slot.release);
  }

  function drain(deadline: number): Promise<void> {
    if ((!isPausedAll() && !closed) || !Number.isSafeInteger(deadline) || deadline <= Date.now()) {
      return Promise.reject(createUnavailableError());
    }
    if (pending === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const finish = () => {
        clearTimeout(timer);
        listeners.delete(finish);
        if ((!isPausedAll() && !closed) || Date.now() >= deadline) {
          reject(createUnavailableError());
        } else {
          resolve();
        }
      };
      timer = setTimeout(
        () => {
          listeners.delete(finish);
          reject(createUnavailableError());
        },
        Math.min(Math.max(1, deadline - Date.now()), 2_147_483_647),
      );
      listeners.add(finish);
    });
  }

  function resume(lane?: WorkLane): void {
    if (closed) throw createUnavailableError();
    if (lane) {
      pausedLanes.delete(lane);
    } else {
      pausedLanes.clear();
    }
    notifyIfIdle();
  }

  function close(): void {
    closed = true;
    pause();
    const shutdownErr = createUnavailableError();
    for (const ctrl of [...activeControllers]) {
      ctrl.abort(shutdownErr);
    }
  }

  function metrics(): WorkAdmissionMetrics {
    return {
      pending,
      completed,
      rejected,
      byLane: { ...byLane },
      pausedLanes: [...pausedLanes],
    };
  }

  return {
    enter,
    run,
    pause,
    drain,
    resume,
    close,
    metrics,
    get paused() {
      return isPausedAll();
    },
    get closed() {
      return closed;
    },
    get pending() {
      return pending;
    },
  };
}

export type WorkAdmission = ReturnType<typeof createWorkAdmission>;

/**
 * Manages named background worker loops / queue consumers with idempotent start and stop.
 */
export function createWorkConsumers() {
  type Instance = { ready: Promise<string>; stopping?: Promise<void>; failed?: boolean };
  type Consumer = {
    start(): Promise<string>;
    stop(id: string): Promise<void>;
    instances: Set<Instance>;
  };
  const consumers = new Set<Consumer>();
  let closed = false;

  function start(consumer: Consumer): Promise<void> {
    if (closed) return Promise.resolve();
    if ([...consumer.instances].some((instance) => instance.failed)) {
      return Promise.reject(createUnavailableError());
    }
    const existing = [...consumer.instances].find((instance) => !instance.stopping);
    if (existing) return existing.ready.then(() => undefined);
    const instance: Instance = {
      ready: Promise.resolve().then(() => consumer.start()),
    };
    consumer.instances.add(instance);
    return instance.ready.then(() => undefined);
  }

  function stop(consumer: Consumer, instance: Instance): Promise<void> {
    instance.stopping ??= instance.ready
      .then((id) => consumer.stop(id))
      .then(() => {
        consumer.instances.delete(instance);
      })
      .catch((error) => {
        instance.failed = true;
        throw error;
      });
    return instance.stopping;
  }

  function stopAll(): Promise<void> {
    return Promise.all(
      [...consumers].flatMap((consumer) =>
        [...consumer.instances].map((instance) => stop(consumer, instance)),
      ),
    ).then(() => undefined);
  }

  return {
    async register(input: { start(): Promise<string>; stop(id: string): Promise<void> }): Promise<void> {
      if (closed) throw createUnavailableError();
      const consumer: Consumer = { ...input, instances: new Set() };
      consumers.add(consumer);
      await start(consumer);
    },
    close(): Promise<void> {
      closed = true;
      return stopAll();
    },
  };
}

export type WorkConsumers = ReturnType<typeof createWorkConsumers>;
