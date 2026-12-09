import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createBrowzzerApplication,
  createDesktopShellState,
} from "../electron/main/composition";
import { TabOperationsGuard } from "../electron/main/core/tabOperations";
import { createWorkAdmission, createWorkConsumers } from "../electron/main/core/workAdmission";
import { createDesktopKeepAwake } from "../electron/main/providers/desktopSystem";
import {
  BrowserActionError,
  ContextLimitError,
  InvalidToolCallsError,
  MAX_ARTIFACT_BYTES,
  MessageRejectedError,
  ModelAuthError,
  ModelCatalogError,
  ModelRequestError,
  ModelWorkspaceSelectionError,
  ObjectStoreConflict,
  OutputLimitError,
  ToolFailureError,
  canReuseWorkCost,
  clearRepeatedFailureCache,
  logFailure,
  logRepeatedFailure,
  modelOutputFailure,
  objectKey,
  objectLimit,
  objectVersion,
  repriceUsd,
  withFailureLog,
  type AdblockPort,
  type AgentLoopPort,
  type AppStorePort,
  type ArtifactStorePort,
  type ComputerPort,
  type DocumentStudioPort,
  type ExtensionHostPort,
  type FailureLogPort,
  type KeepAwakePort,
  type LocalFilesPort,
  type LockPort,
  type McpIntegrationPort,
  type ModelBackendPort,
  type RateLimiterPort,
  type SchedulePort,
  type SpeechPort,
  type ToolExecutorPort,
  type TrashPort,
  type UserRequestsPort,
  type VaultPort,
  type VpnTunnelPort,
} from "../electron/main/ports";

function createMockStore(flushSpy = vi.fn()): AppStorePort {
  return {
    getSettings: () => ({} as never),
    updateSettings: () => ({} as never),
    getWorkspaces: () => ({ activeWorkspaceId: "ws-1", workspaces: [] }),
    getBookmarks: () => [],
    getHistory: () => [],
    getDownloads: () => [],
    setPersistedTabs: () => {},
    getBlockedTotal: () => 0,
    incrementBlockedTotal: () => {},
    flushSync: flushSpy,
  };
}

function createMockVault(): VaultPort {
  return {
    isEncryptionAvailable: () => true,
    listEntries: () => [],
    upsertEntry: () => ({
      id: "v-1",
      workspaceId: "ws-1",
      origin: "https://example.com",
      username: "u",
      hasTotp: false,
      updatedAt: 1,
    }),
    getCredentials: () => null,
    deleteEntry: () => false,
    clearWorkspace: () => {},
    setTotpSecret: () => false,
    getTotpCode: () => null,
  };
}

function createMockDocStudio(): DocumentStudioPort {
  return {
    getState: () => null,
    saveState: (s) => s,
    listRecent: () => [],
  };
}

describe("Phase 1: Strict Hexagonal Architecture Invariants", () => {
  it("enforces pure inward-pointing ports with zero outward concrete imports, cycles, or main singletons", () => {
    const portsDir = path.resolve(__dirname, "../electron/main/ports");
    const files = fs.readdirSync(portsDir).filter((f) => f.endsWith(".ts"));

    const expectedFiles = [
      "agent.ts",
      "approvals.ts",
      "artifacts.ts",
      "browserCapabilities.ts",
      "computer.ts",
      "failureLog.ts",
      "index.ts",
      "integrations.ts",
      "localFiles.ts",
      "locks.ts",
      "memory.ts",
      "models.ts",
      "proactivity.ts",
      "schedules.ts",
      "speech.ts",
      "storage.ts",
      "tasks.ts",
      "traces.ts",
      "trash.ts",
      "trust.ts",
      "vault.ts",
    ];
    for (const expected of expectedFiles) {
      expect(files).toContain(expected);
    }

    const forbiddenOutwardPattern =
      /from\s+["']\.\.\/(?:agent|browser|core|ipc|network|providers|smtc|spotify|storage)\//;
    const graph = new Map<string, string[]>();

    for (const file of files) {
      const fullPath = path.join(portsDir, file);
      const source = fs.readFileSync(fullPath, "utf8");
      expect(source).not.toMatch(/^let\s+/m);
      expect(source).not.toMatch(forbiddenOutwardPattern);

      const deps: string[] = [];
      for (const match of source.matchAll(/from\s+["']([^"']+)["']/g)) {
        const spec = match[1];
        if (spec.startsWith("./")) {
          deps.push(`${spec.slice(2)}.ts`);
        }
      }
      graph.set(file, deps);
    }

    const visitState = new Map<string, "visiting" | "done">();
    const visit = (node: string, stack: string[]) => {
      const s = visitState.get(node);
      if (s === "visiting") {
        throw new Error(`Circular import detected: ${[...stack, node].join(" -> ")}`);
      }
      if (s === "done") return;
      visitState.set(node, "visiting");
      for (const next of graph.get(node) ?? []) {
        visit(next, [...stack, node]);
      }
      visitState.set(node, "done");
    };
    for (const node of graph.keys()) visit(node, []);

    const indexPath = path.resolve(__dirname, "../electron/main/index.ts");
    const indexSrc = fs.readFileSync(indexPath, "utf8");
    expect(indexSrc).not.toMatch(/^let\s+/m);
  });
});

describe("Phase 1: Priority-Lane WorkAdmission, Abort Cascade & Consumers", () => {
  it("pauses background lane selectively while keeping interactive lane active and tracks metrics", async () => {
    const admission = createWorkAdmission();
    admission.pause("background");

    expect(admission.paused).toBe(false);
    expect(admission.run(async () => "bg", { lane: "background" })).toBeUndefined();
    expect(admission.metrics().rejected).toBe(1);
    expect(admission.metrics().pausedLanes).toEqual(["background"]);

    const interactiveResult = await admission.run(async () => "chat-ok", { lane: "interactive" });
    expect(interactiveResult).toBe("chat-ok");

    admission.resume("background");
    await expect(admission.run(async () => "bg-resumed", { lane: "background" })).resolves.toBe(
      "bg-resumed",
    );
    expect(admission.metrics().completed).toBe(2);
    expect(admission.metrics().pending).toBe(0);
  });

  it("propagates shutdown AbortSignal directly to in-flight tasks and drains cleanly", async () => {
    const admission = createWorkAdmission();
    let seenAbort = false;
    let releaseTask!: () => void;

    const inFlight = admission.run(
      (signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener("abort", () => {
            seenAbort = true;
          });
          releaseTask = () => resolve("cleaned");
        }),
      { lane: "maintenance" },
    );
    expect(inFlight).toBeDefined();
    expect(admission.pending).toBe(1);
    await Promise.resolve();

    admission.close();
    expect(seenAbort).toBe(true);
    expect(admission.closed).toBe(true);

    const drainPromise = admission.drain(Date.now() + 2_000);
    releaseTask();
    await expect(inFlight).resolves.toBe("cleaned");
    await expect(drainPromise).resolves.toBeUndefined();
    expect(() => admission.resume()).toThrow(/Work admission is paused/);
  });

  it("rejects drain with 503 if deadline expires while work remains pending", async () => {
    const admission = createWorkAdmission();
    admission.enter();
    admission.pause();

    await expect(admission.drain(Date.now() + 25)).rejects.toMatchObject({ statusCode: 503 });
  });

  it("starts consumers idempotently and stops all on close", async () => {
    const consumers = createWorkConsumers();
    const stopped: string[] = [];

    await consumers.register({
      start: async () => "worker-alpha",
      stop: async (id) => {
        stopped.push(id);
      },
    });
    await consumers.register({
      start: async () => "worker-beta",
      stop: async (id) => {
        stopped.push(id);
      },
    });

    await consumers.close();
    expect(stopped).toEqual(["worker-alpha", "worker-beta"]);
    await expect(
      consumers.register({ start: async () => "late", stop: async () => {} }),
    ).rejects.toMatchObject({ statusCode: 503 });
  });
});

describe("Phase 1: DAG Boot Scheduler, Health Diagnostics & Fault Isolation", () => {
  it("resolves out-of-order boot DAG dependencies, isolates non-critical failures, and reports telemetry", async () => {
    const order: string[] = [];
    const lifecycleHistory: string[] = [];
    const failureRecord = vi.fn();

    const app = createBrowzzerApplication({
      dataDir: "C:/nonexistent-dag-test",
      onLifecycleChanged: (s) => lifecycleHistory.push(s),
      adapters: {
        store: createMockStore(),
        vault: createMockVault(),
        docStudioStore: createMockDocStudio(),
        rateLimiter: {
          incrementCaptchaQueue: () => {},
          decrementCaptchaQueue: () => {},
          isPausedForCaptcha: () => false,
          waitForTurn: async () => ({ domain: "example.com" }),
          getPendingNoticesXml: () => null,
        },
        userRequests: {
          listViews: () => [],
          answer: async () => true,
          answerForTab: async () => undefined,
          pageClosed: async () => {},
        },
        trash: { ready: async () => true, put: async () => {} },
        keepAwake: { set: () => {}, acquire: () => () => {} },
        failureLog: { record: failureRecord },
        vpn: {
          getWorkspaceStatus: (wsId) => ({
            workspaceId: wsId,
            backend: "off",
            phase: "disconnected",
            killSwitchActive: false,
            killSwitchBlockedCount: 0,
            webrtcStrict: false,
            circuitEpoch: 0,
          }),
        } as VpnTunnelPort,
        adblock: {
          isEnabled: () => true,
          getStats: () => ({
            enabled: true,
            statusKind: "active",
            blockedTotal: 0,
            blockedOnActiveTab: 0,
            blockedHostsOnActiveTab: [],
            exceptedSites: [],
            isActiveTabExcepted: false,
            ruleCount: 0,
            cosmeticRulesCount: 0,
            scriptletsCount: 0,
            detectedAdblockExtensions: [],
            lastUpdated: "",
          }),
        } as AdblockPort,
        extensions: { listExtensions: () => [] } as ExtensionHostPort,
      },
    });

    // Register intentionally out-of-order: deploy -> plugin-fail -> db
    app.registerBootStage(
      "ready-hook",
      () => {
        order.push("ready-hook");
      },
      { after: ["vault"] },
    );
    app.registerBootStage(
      "optional-slow-plugin",
      () =>
        new Promise<void>((_resolve, reject) => {
          setTimeout(() => reject(new Error("plugin unavailable")), 5);
        }),
      { after: ["db"], critical: false, timeoutMs: 2_000 },
    );
    app.registerBootStage(
      "vault",
      () => {
        order.push("vault");
      },
      { after: ["db"] },
    );
    app.registerBootStage("db", () => {
      order.push("db");
    });

    await app.boot();
    expect(order).toEqual(["db", "vault", "ready-hook"]);
    expect(lifecycleHistory).toEqual(["booting", "ready"]);
    expect(failureRecord).toHaveBeenCalledTimes(1);

    const health = app.getHealthReport();
    expect(health.state).toBe("ready");
    const stages = health.bootStages.map((s) => `${s.name}:${s.status}`);
    expect(stages).toHaveLength(4);
    expect(stages).toEqual(
      expect.arrayContaining([
        "db:ok",
        "optional-slow-plugin:failed",
        "vault:ok",
        "ready-hook:ok",
      ]),
    );
    expect(stages.indexOf("db:ok")).toBeLessThan(stages.indexOf("vault:ok"));
    expect(stages.indexOf("db:ok")).toBeLessThan(stages.indexOf("optional-slow-plugin:failed"));
    expect(stages.indexOf("vault:ok")).toBeLessThan(stages.indexOf("ready-hook:ok"));
    expect(health.registeredAdapters).toContain("vpn");
    expect(health.registeredAdapters).toContain("adblock");

    const shut = await app.shutdown(1_000);
    expect(shut.drained).toBe(true);
    expect(app.getHealthReport().shutdownReport).toEqual(shut);
    expect(app.getHealthReport().state).toBe("disposed");
  });

  it("detects circular boot dependencies upfront before executing hooks", async () => {
    const spy = vi.fn();
    const app = createBrowzzerApplication({
      dataDir: "C:/nonexistent-cycle-test",
      adapters: {
        store: createMockStore(),
        vault: createMockVault(),
        docStudioStore: createMockDocStudio(),
        rateLimiter: {
          incrementCaptchaQueue: () => {},
          decrementCaptchaQueue: () => {},
          isPausedForCaptcha: () => false,
          waitForTurn: async () => ({ domain: "example.com" }),
          getPendingNoticesXml: () => null,
        },
        userRequests: {
          listViews: () => [],
          answer: async () => true,
          answerForTab: async () => undefined,
          pageClosed: async () => {},
        },
        trash: { ready: async () => true, put: async () => {} },
        keepAwake: { set: () => {}, acquire: () => () => {} },
        failureLog: { record: () => {} },
      },
    });

    app.registerBootStage("a", spy, { after: ["b"] });
    app.registerBootStage("b", spy, { after: ["a"] });

    await expect(app.boot()).rejects.toThrow(/Circular boot stage dependency/);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("Phase 1: FailureLog AsyncLocalStorage & Artifacts Validation", () => {
  it("routes scoped failures via AsyncLocalStorage and deduplicates repeated failures", () => {
    clearRepeatedFailureCache();
    const captured: Array<{ event: string; count?: unknown }> = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      withFailureLog(
        (event, _error, context) => {
          captured.push({ event, count: context?.count });
        },
        () => {
          logFailure("unit_test_event", Object.assign(new Error("boom"), { status: 429 }));
          logRepeatedFailure("poll_err", "source-a", new Error("timeout"));
          logRepeatedFailure("poll_err", "source-a", new Error("timeout"));
          logRepeatedFailure("poll_err", "source-a", new Error("timeout"));
          logRepeatedFailure("poll_err", "source-b", new Error("timeout"));
        },
      );

      expect(captured).toHaveLength(3);
      expect(captured[0].event).toBe("unit_test_event");
      expect(captured[1]).toEqual({ event: "poll_err", count: 1 });
      expect(captured[2]).toEqual({ event: "poll_err", count: 1 });
    } finally {
      errSpy.mockRestore();
      clearRepeatedFailureCache();
    }
  });

  it("enforces strict object keys, byte limits, and version formats", () => {
    const validUuid = "12345678-1234-4123-8123-123456789abc";
    expect(objectKey(`artifacts/${validUuid}`)).toBe(`artifacts/${validUuid}`);
    expect(objectKey(`sessions/${validUuid}.jsonl`)).toBe(`sessions/${validUuid}.jsonl`);
    expect(objectKey("memory/MEMORY.md")).toBe("memory/MEMORY.md");
    expect(() => objectKey("../etc/passwd")).toThrow(/invalid/);
    expect(() => objectKey("artifacts/not-a-uuid")).toThrow(/invalid/);

    expect(objectLimit(1024)).toBe(1024);
    expect(objectLimit(MAX_ARTIFACT_BYTES)).toBe(MAX_ARTIFACT_BYTES);
    expect(() => objectLimit(0)).toThrow(/size limit/);
    expect(() => objectLimit(MAX_ARTIFACT_BYTES + 1)).toThrow(/size limit/);

    expect(objectVersion("v1.0_etag")).toBe("v1.0_etag");
    expect(() => objectVersion("bad/version")).toThrow(/version is invalid/);
    expect(new ObjectStoreConflict().message).toContain("private file changed");
  });
});

describe("Phase 1: Composition Port Overrides, Pricing, Errors & KeepAwake", () => {
  it("runs full port overrides, shell state & LIFO teardown with isolated error recovery", async () => {
    const flushSpy = vi.fn();
    const failureRecord = vi.fn();
    const failureClose = vi.fn();
    const stopSpy = vi.fn();
    const scheduleInit = vi.fn(async () => {});
    const scheduleClose = vi.fn(async () => {});
    const mcpClose = vi.fn(async () => {});
    const artifactClose = vi.fn(async () => {});
    const speechClose = vi.fn(async () => {});
    const computerDispose = vi.fn(async () => {});
    const keepAwakeSet = vi.fn();
    const events: string[] = [];

    const mockComputer: ComputerPort = {
      act: async () => ({ url: "https://example.com", text: "ok" }),
      screenshot: async () => null,
      screenStatus: () => ({ state: "live" }),
      currentPage: async () => null,
      hold: async () => {},
      close: async () => {},
      clear: async () => {},
      discard: async () => {},
      dispose: computerDispose,
    };
    const mockModelBackend: ModelBackendPort = {
      requestFacts: () => ({ requestPhase: "stream" }),
      estimateCost: (model, usage) =>
        model.choice.pricing ? repriceUsd(model.choice.pricing, usage) : null,
      async *streamTurn() {
        yield { type: "start" };
        yield { type: "done" };
      },
    };
    const mockArtifacts: ArtifactStorePort = {
      store: async (name, mimeType, bytes) => ({
        id: "art-1",
        name,
        mimeType,
        size: bytes.byteLength,
        version: 1,
        sha256: "abc",
        createdAt: new Date().toISOString(),
      }),
      read: async () => null,
      list: async () => [],
      delete: async () => true,
      close: artifactClose,
    };
    const mockLocalFiles: LocalFilesPort = {
      enabled: () => false,
      execute: async () => ({ ok: false, error: "disabled" }),
    };
    const mockLocks: LockPort = {
      withTurnLock: async (_turnId, fn) => fn(1),
    };
    const mockSchedules: SchedulePort = {
      initialize: scheduleInit,
      list: async () => [],
      pause: async () => {},
      close: scheduleClose,
    };
    const mockIntegrations: McpIntegrationPort = {
      listConnectedServers: async () => [],
      callTool: async () => ({}),
      close: mcpClose,
    };
    const mockSpeech: SpeechPort = {
      transcribe: async () => "",
      synthesize: async () => ({ bytes: Buffer.alloc(0), mimeType: "audio/ogg" }),
      close: speechClose,
    };
    const mockToolExecutor: ToolExecutorPort = {
      clearCache: () => {},
      execute: async () => ({ output: "ok" }),
    };
    const mockAiLoop: AgentLoopPort = {
      getState: () => ({
        sessionId: "s-1",
        status: "idle",
        activeTabId: null,
        messages: [],
        rateNotices: [],
      }),
      sendUserMessage: async () => {},
      steer: () => {},
      stop: stopSpy,
      clearSession: () => {},
    };

    const tabOps = new TabOperationsGuard();
    const app = createBrowzzerApplication({
      dataDir: "C:/nonexistent-test-dir",
      adapters: {
        store: createMockStore(flushSpy),
        vault: createMockVault(),
        docStudioStore: { getState: () => null, saveState: (s) => s, listRecent: () => [] } as DocumentStudioPort,
        rateLimiter: {
          incrementCaptchaQueue: () => {},
          decrementCaptchaQueue: () => {},
          isPausedForCaptcha: () => false,
          waitForTurn: async () => ({ domain: "example.com" }),
          getPendingNoticesXml: () => null,
        } as RateLimiterPort,
        userRequests: {
          listViews: () => [],
          answer: async () => true,
          answerForTab: async () => undefined,
          pageClosed: async () => {},
        } as UserRequestsPort,
        tabOperations: tabOps,
        trash: { ready: async () => true, put: async () => {} } as TrashPort,
        keepAwake: { set: keepAwakeSet, acquire: () => () => {} } as KeepAwakePort,
        failureLog: { record: failureRecord, close: failureClose } as FailureLogPort,
        computer: mockComputer,
        modelBackend: mockModelBackend,
        artifacts: mockArtifacts,
        localFiles: mockLocalFiles,
        locks: mockLocks,
        schedules: mockSchedules,
        integrations: mockIntegrations,
        speech: mockSpeech,
        createToolExecutor: () => mockToolExecutor,
        createAiLoop: () => mockAiLoop,
      },
    });

    await app.boot();
    expect(scheduleInit).toHaveBeenCalledTimes(1);
    expect(app.modelBackend?.requestFacts?.({})).toEqual({ requestPhase: "stream" });
    expect(await app.locks?.withTurnLock("t-1", async (tok) => tok)).toBe(1);

    const shellState = createDesktopShellState("browzzer://settings");
    expect(shellState.pendingLaunchUrl).toBe("browzzer://settings");

    const first = app.attachAgent({ tabPool: {} as never, onChatStateChanged: () => {} });
    expect(app.getAgentRuntime()).toBe(first);

    app.registerTeardown("first", () => {
      events.push("teardown:first");
    });
    app.registerTeardown("failing", () => {
      events.push("teardown:failing");
      throw new Error("boom");
    });
    app.registerTeardown("last", () => {
      events.push("teardown:last");
    });

    const report = await app.shutdown(1_000);
    expect(report.drained).toBe(true);
    expect(report.errors).toEqual([{ name: "failing", error: "boom" }]);
    expect(events).toEqual(["teardown:last", "teardown:failing", "teardown:first"]);
    expect(tabOps.isDisposed()).toBe(true);
    expect(keepAwakeSet).toHaveBeenCalledWith(false);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(scheduleClose).toHaveBeenCalledTimes(1);
    expect(mcpClose).toHaveBeenCalledTimes(1);
    expect(artifactClose).toHaveBeenCalledTimes(1);
    expect(speechClose).toHaveBeenCalledTimes(1);
    expect(computerDispose).toHaveBeenCalledTimes(1);
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(failureClose).toHaveBeenCalledTimes(1);

    const repeat = await app.shutdown(1_000);
    expect(repeat).toEqual(report);
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(() => tabOps.resume()).toThrow(/disposed/);
  });

  it("provides exact pricing math, error inheritance, and KeepAwake safety", () => {
    const usd = repriceUsd(
      {
        inputPerMillionUsd: 3,
        cachedReadPerMillionUsd: 0.3,
        cacheWritePerMillionUsd: 3.75,
        outputPerMillionUsd: 15,
      },
      {
        inputTokens: 1_000_000,
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 1_000_000,
        outputTokens: 100_000,
      },
    );
    expect(usd).toBeCloseTo(3 + 0.3 + 3.75 + 1.5, 6);
    expect(canReuseWorkCost("sig-a", "sig-a")).toBe(true);
    expect(canReuseWorkCost("sig-a", "sig-b")).toBe(false);

    const contextErr = new ContextLimitError();
    expect(contextErr instanceof ModelRequestError).toBe(true);
    expect(contextErr.failure?.kind).toBe("context_too_large");

    const invalidToolErr = new InvalidToolCallsError("tab_open", "Bad URL");
    expect(invalidToolErr instanceof ToolFailureError).toBe(true);
    expect(modelOutputFailure(invalidToolErr)).toBe("invalid_tool_calls");
    expect(modelOutputFailure(new OutputLimitError())).toBe("output_limit");

    const rejected = new MessageRejectedError("empty_message", "Message empty");
    expect(rejected.reason).toBe("empty_message");

    expect(new BrowserActionError("browser_script_paused", "Sealed").statusCode).toBe(423);
    expect(new BrowserActionError("browser_click_intercepted").statusCode).toBe(409);

    const wsErr = new ModelWorkspaceSelectionError([{ id: "w1", name: "Primary" }]);
    expect(wsErr instanceof ModelAuthError).toBe(true);
    expect(new ModelCatalogError([{ path: "/v1/models", status: 502, detail: "Bad gw" }]).message).toContain("HTTP 502");

    const keepAwake = createDesktopKeepAwake();
    const release = keepAwake.acquire("test-job");
    keepAwake.set(true);
    release();
    keepAwake.dispose();
  });
});
