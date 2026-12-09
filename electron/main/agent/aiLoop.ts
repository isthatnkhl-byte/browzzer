import crypto from "node:crypto";
import os from "node:os";
import { join } from "node:path";
import type {
  AiProviderConfig,
  BrowserSettings,
  ChatLoopState,
  ChatMessageView,
  ToolCallLog,
} from "../../../shared/types";
import type {
  BrowzzerDatabasePort,
  MemoryBrief,
  ModelTracesPort,
  TaskPort,
  TaskRecord,
} from "../ports";
import type { TabPoolManager } from "../browser/tabManager";
import { redactSensitiveUrlParams } from "../browser/urlUtils";
import {
  searchMessagesFtsPaginated,
  type MessageSearchPage,
} from "../storage/fts";
import { ensureSqliteThread } from "../storage/traces";
import { requeueReadOnlyTurnFenced, TURN_READ_ONLY_RETRY_DELAY_MS } from "../core/locks";
import { AdmissionPausedError, StepAdmissions } from "./admissions";
import { TaskCoordinator } from "./tasks";
import { createToolProgress, type ToolBatchOutcome } from "./toolProgress";
import {
  closeInterruptedConversationTurns,
  SessionCheckpointStore,
  type CheckpointMessage,
} from "./checkpoint";
import {
  ClaudeAcpHost,
  CLI_AGENT_PRESETS,
  isCliAgentProvider,
} from "./claudeAcpHost";
import {
  cacheRetentionForIdle,
  isContextExhausted,
  modelContext,
  pruneEarlierResults,
  pruneRecentImages,
  threadPromptCacheKey,
  WARM_CACHE_MS,
  type TimestampedConversationTurn,
} from "./contextBudget";
import { createContextOutput } from "./contextOutput";
import { modelFailure, ModelCooldownTracker } from "./failureTaxonomy";
import { streamWithFallback } from "./fallback";
import { lighterEffort, probeOllamaCapabilities, resolveModelSpec } from "./modelCatalog";
import {
  buildGeminiContents,
  collectStreamedTurn,
  estimateConversationTokens,
  parseGeminiCandidateParts,
  streamProviderTurn,
  type ConversationTurn,
  type GeminiCandidatePart,
  type ModelTurnResponse,
} from "./models";
import {
  compactOwnerContext,
  firstInstruction,
  localResultTimes,
  observerInstruction,
  ownerContext,
  requestParts,
  scheduledInstruction,
  systemPrompt,
  type PromptContextInput,
  type PromptTaskEntry,
} from "./prompt";
import {
  forgetSentMemory,
  prepareSentMemory,
  type SentMemoryMode,
  type SentMemoryStore,
} from "./sentMemory";
import type { AgentRateLimiter } from "./rateLimiter";
import {
  AGENT_TOOL_DEFINITIONS,
  type ToolExecutor,
  wrapUntrusted,
} from "./toolExecutor";
import {
  CoordinatorHandoffGuard,
  CoordinatorHandoffLockedError,
  type ThreadQueue,
} from "./threadQueue";
import { cancelTurnOperations, withTurnCancellation } from "./turnCancellation";

export type { ConversationTurn, GeminiCandidatePart };
export { buildGeminiContents, parseGeminiCandidateParts };

export interface ModelToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  thoughtSignature?: string;
}

const MAX_AGENT_STEPS = 25;

const READ_ONLY_TURN_TOOLS = new Set([
  "tab_list",
  "tab_read",
  "tab_diff",
  "tab_wait",
  "tab_read_markdown",
  "tab_find_by_text",
  "task",
  "send_message",
]);

function delayAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Turn aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Turn aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface SendMessageRunOptions {
  scheduleCache?: "short" | "long";
  observerSources?: string;
  memoryBrief?: MemoryBrief;
  proactivity?: PromptContextInput["proactivity"];
  retryDelayMs?: number;
}

/**
 * Agentic Cloud Loop + `ChatRequestBuilder` + Active-Tab Injector,
 * running locally against your chosen LLM provider (Anthropic, OpenAI, Gemini, Ollama, Claude ACP).
 */
export class AiAgentLoop {
  private readonly tabPool: TabPoolManager;
  private readonly toolExecutor: ToolExecutor;
  private readonly rateLimiter: AgentRateLimiter;
  private readonly getSettings: () => BrowserSettings;
  private readonly claudeAcp = new ClaudeAcpHost();
  private readonly onStateChanged: (state: ChatLoopState) => void;
  private readonly threadQueue?: ThreadQueue;
  private readonly traces?: ModelTracesPort;
  private readonly database?: BrowzzerDatabasePort;
  private readonly tasks?: TaskPort;
  private readonly recallMemory?: (
    query: string,
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<MemoryBrief | null>;
  private readonly coordinatorGuard = new CoordinatorHandoffGuard();
  private readonly cooldowns = new ModelCooldownTracker();
  private readonly ollamaContextCache = new Map<string, number>();
  private readonly sentMemory: SentMemoryStore = new Map();
  private readonly contextOutput: ReturnType<typeof createContextOutput>;
  private readonly checkpoints: SessionCheckpointStore;

  private sessionId = `chat-${crypto.randomUUID().slice(0, 8)}`;
  private messages: ChatMessageView[] = [];
  private status: ChatLoopState["status"] = "idle";
  private error: string | undefined;
  private activeAbort: AbortController | null = null;
  private activeTurnId: string | null = null;
  private pendingSteer: string | null = null;
  private requestStartedAt = Date.now();
  private lastActivityAt = Date.now();
  private lastContextUsedTokens = 0;
  private lastCachedProvider: string | undefined;
  private lastCachedModel: string | undefined;

  constructor(opts: {
    tabPool: TabPoolManager;
    toolExecutor: ToolExecutor;
    rateLimiter: AgentRateLimiter;
    getSettings: () => BrowserSettings;
    onStateChanged: (state: ChatLoopState) => void;
    threadQueue?: ThreadQueue;
    traces?: ModelTracesPort;
    tasks?: TaskPort;
    database?: BrowzzerDatabasePort;
    dataDir?: string;
    recallMemory?: (
      query: string,
      sessionId: string,
      signal?: AbortSignal,
    ) => Promise<MemoryBrief | null>;
  }) {
    this.tabPool = opts.tabPool;
    this.toolExecutor = opts.toolExecutor;
    this.rateLimiter = opts.rateLimiter;
    this.getSettings = opts.getSettings;
    this.onStateChanged = opts.onStateChanged;
    this.threadQueue = opts.threadQueue;
    this.traces = opts.traces;
    this.database = opts.database;
    this.recallMemory = opts.recallMemory;
    const baseDataDir = opts.dataDir || join(os.tmpdir(), "browzzer-agent");
    this.tasks =
      opts.tasks ??
      (opts.database
        ? new TaskCoordinator({
            database: opts.database,
            taskFilesRoot: baseDataDir,
          })
        : undefined);
    this.contextOutput = createContextOutput(join(baseDataDir, "outputs"));
    this.checkpoints = new SessionCheckpointStore(join(baseDataDir, "sessions"));
  }

  getTasks(): TaskPort | undefined {
    return this.tasks;
  }

  /**
   * Executes a queued background task turn in an isolated scratch conversation
   * under the turn's fenced lease signal, enforcing StepAdmissions & 5x toolProgress.
   */
  async runBackgroundTaskTurn(ctx: {
    task: TaskRecord;
    turnId: string;
    threadId: string;
    sessionId: string;
    prompt: string;
    signal: AbortSignal;
  }): Promise<{ result: string; finishMessageId?: string }> {
    const settings = this.getSettings();
    const ai = settings.ai;

    const scratch: TimestampedConversationTurn[] = [
      { role: "user", text: ctx.prompt || ctx.task.doneWhen, timestamp: Date.now() },
    ];
    const progress = createToolProgress(5);
    const taskCtxPrompt = await this.buildPromptContext(null, ctx.signal, ai, {
      prompt: ctx.prompt || ctx.task.doneWhen,
      step: 0,
      taskContext: {
        id: ctx.task.id,
        title: ctx.task.title,
        doneWhen: ctx.task.doneWhen,
        revision: ctx.task.revision,
      },
      background: true,
    });
    const taskHeader = `<task_context id="${ctx.task.id}" revision="${ctx.task.revision}" doneWhen="${ctx.task.doneWhen}">\nTitle: ${ctx.task.title}\n</task_context>`;
    const firstTurnDynamicSuffix = [taskHeader, taskCtxPrompt.dynamicSystemSuffix]
      .filter(Boolean)
      .join("\n");

    for (let step = 0; step < MAX_AGENT_STEPS; step++) {
      ctx.signal.throwIfAborted();
      const { turns: pruned } = pruneRecentImages(closeInterruptedConversationTurns(scratch));
      const reply = await this.callProvider(
        ai,
        taskCtxPrompt.systemText,
        taskCtxPrompt.ownerContextText,
        step === 0 ? firstTurnDynamicSuffix : undefined,
        pruned,
        ctx.signal,
        {
          stableCache: taskCtxPrompt.stableCache,
          moveOwnerFirst: taskCtxPrompt.moveOwnerFirst,
        },
      );
      if (step === 0) taskCtxPrompt.commitMemory?.();

      if (reply.toolCalls.length === 0) {
        const finalText = reply.text.trim() || `Completed task "${ctx.task.title}".`;
        const msgId = crypto.randomUUID();
        this.persistSqlMessage({
          id: msgId,
          role: "assistant",
          text: finalText,
          turnId: ctx.turnId,
          createdAt: Date.now(),
        });
        return { result: finalText, finishMessageId: msgId };
      }

      scratch.push({
        role: "assistant",
        text: reply.text,
        provider: reply.provider,
        model: reply.model,
        toolCalls: reply.toolCalls,
        rawGeminiParts: reply.rawGeminiParts,
        timestamp: Date.now(),
      });

      const stepAdmissions = new StepAdmissions(ctx.signal);
      const batchOutcomes: ToolBatchOutcome[] = [];
      const results: Array<{ id: string; name: string; output: string; isError?: boolean }> = [];

      const calls = await Promise.all(
        reply.toolCalls.map(async (tc) => {
          let out: { output: string; isError?: boolean };
          try {
            out = await stepAdmissions.run((sig) =>
              this.toolExecutor.execute({
                toolCallId: tc.id,
                sessionId: ctx.sessionId,
                name: tc.name,
                input: tc.input,
                turnId: ctx.turnId,
                threadId: ctx.threadId,
                flattenPresentationOnRetry: progress.rejected(tc.name),
                signal: sig,
              }),
            );
          } catch (err) {
            out = {
              output: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
          batchOutcomes.push({ name: tc.name, ...(out.isError ? { error: out.output } : {}) });
          return { id: tc.id, name: tc.name, output: out.output, isError: out.isError };
        }),
      );
      results.push(...calls);

      if (progress.stopped(batchOutcomes)) {
        const breakerErr = progress.failure(redactSensitiveUrlParams);
        if (breakerErr) throw breakerErr;
      }

      scratch.push({
        role: "user",
        text: "Tool execution results attached.",
        toolResults: results,
        timestamp: Date.now(),
      });
    }

    return { result: `Reached max steps (${MAX_AGENT_STEPS}) for "${ctx.task.title}".` };
  }

  preparePromptMemory(brief: MemoryBrief, mode: SentMemoryMode = "reuse") {
    return prepareSentMemory(this.sessionId, brief, mode, this.sentMemory);
  }

  getCheckpoints(): SessionCheckpointStore {
    return this.checkpoints;
  }

  /**
   * Resumes a persisted session from disk, running crash recovery (`completeAssistantMessage`,
   * `dropFailedInput`, `closeInterruptedCalls`) and restoring safe message state.
   */
  resumeSession(threadId: string): { recoveredCount: number; rebased: boolean } {
    this.stop();
    const { messages, rebased } = this.checkpoints.loadRecovered(threadId);
    this.sessionId = threadId;
    this.messages = messages.flatMap((m): ChatMessageView[] => {
      if (m.role !== "user" && m.role !== "assistant") return [];
      const text =
        typeof m.content === "string"
          ? m.content
          : m.content
              .filter((p) => p.type === "text" && typeof p.text === "string")
              .map((p) => p.text!)
              .join("\n");
      return [{ id: m.id, role: m.role, text, timestamp: m.timestamp }];
    });
    this.publish();
    return { recoveredCount: this.messages.length, rebased };
  }

  /**
   * Searches persisted chat history via SQLite FTS5 (`messages_fts`) with cursor pagination,
   * falling back to in-memory message matching when no database is attached.
   */
  searchChatHistory(
    rawQuery: string,
    opts: {
      limit?: number;
      cursorId?: string;
      fromIso?: string;
      toIso?: string;
      order?: "relevance" | "newest";
    } = {},
  ): MessageSearchPage {
    if (this.database && !this.database.isClosed()) {
      return searchMessagesFtsPaginated(
        this.database.primary,
        "owner-local",
        rawQuery,
        opts,
      );
    }
    const q = rawQuery.trim().toLowerCase();
    if (!q) return { hits: [], totalMatches: 0, complete: true, nextCursor: null };
    const matched = this.messages
      .filter((m) => m.text.toLowerCase().includes(q))
      .map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        excerpt: m.text.slice(0, 240),
        shortened: m.text.length > 1200,
        threadId: this.sessionId,
        createdAt: new Date(m.timestamp).toISOString(),
        rank: 0,
      }));
    const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 20)));
    const picked = matched.slice(0, limit);
    return {
      hits: picked,
      totalMatches: matched.length,
      complete: picked.length >= matched.length,
      nextCursor: picked.length < matched.length ? picked[picked.length - 1]!.id : null,
    };
  }

  private persistSqlMessage(entry: {
    id: string;
    role: "user" | "assistant" | "system";
    text: string;
    turnId?: string;
    createdAt?: number;
  }): void {
    if (!this.database || this.database.isClosed() || !entry.text) return;
    try {
      const iso = new Date(entry.createdAt ?? Date.now()).toISOString();
      ensureSqliteThread(this.database, "owner-local", this.sessionId, iso);
      if (entry.turnId) {
        this.database.primary.run(
          `INSERT OR IGNORE INTO turns(id, owner_id, thread_id, source, prompt, status, created_at)
           VALUES (?, 'owner-local', ?, 'chat', '', 'running', ?)`,
          entry.turnId,
          this.sessionId,
          iso,
        );
      }
      this.database.primary.run(
        `INSERT OR IGNORE INTO messages(id, owner_id, role, text, thread_id, turn_id, created_at)
         VALUES (?, 'owner-local', ?, ?, ?, ?, ?)`,
        entry.id,
        entry.role,
        entry.text,
        this.sessionId,
        entry.turnId ?? null,
        iso,
      );
    } catch {
      // Persistence failure must never interrupt a live conversation step
    }
  }

  private persistConversationCheckpoint(turns: TimestampedConversationTurn[]): void {
    try {
      const checkpointMsgs: CheckpointMessage[] = turns.flatMap((t, idx): CheckpointMessage[] => {
        if (t.role === "assistant") {
          const content = [
            ...(t.text ? [{ type: "text" as const, text: t.text }] : []),
            ...(t.toolCalls ?? []).map((tc) => ({
              type: "toolCall" as const,
              id: tc.id,
              name: tc.name,
              arguments: tc.input,
            })),
          ];
          return [
            {
              id: `ckpt-a-${idx}`,
              role: "assistant" as const,
              content,
              stopReason: t.toolCalls?.length ? ("toolUse" as const) : ("stop" as const),
              timestamp: t.timestamp ?? Date.now(),
            },
          ];
        }
        if (t.toolResults?.length) {
          return t.toolResults.map((tr, rIdx) => ({
            id: `ckpt-r-${idx}-${rIdx}`,
            role: "toolResult" as const,
            toolCallId: tr.id,
            toolName: tr.name,
            content: [
              { type: "text" as const, text: tr.output },
              ...(rIdx === 0 && t.screenshotBase64
                ? [{ type: "image" as const, data: t.screenshotBase64, mimeType: "image/jpeg" }]
                : []),
            ],
            isError: Boolean(tr.isError),
            timestamp: t.timestamp ?? Date.now(),
          }));
        }
        return [
          {
            id: `ckpt-u-${idx}`,
            role: "user" as const,
            content: t.text,
            timestamp: t.timestamp ?? Date.now(),
          },
        ];
      });
      this.checkpoints.saveMessages(this.sessionId, checkpointMsgs);
    } catch {
      // Checkpoint write failure must never block live agent step
    }
  }

  getState(): ChatLoopState {
    return {
      sessionId: this.sessionId,
      status: this.status,
      error: this.error,
      activeTabId: this.tabPool.getActiveTabId(),
      messages: this.messages,
      rateNotices: [],
    };
  }

  clearSession(): void {
    this.stop();
    if (this.threadQueue) {
      void this.threadQueue.clearChat().catch(() => {});
    }
    forgetSentMemory(this.sessionId, this.sentMemory);
    this.sessionId = `chat-${crypto.randomUUID().slice(0, 8)}`;
    this.messages = [];
    this.error = undefined;
    this.requestStartedAt = Date.now();
    this.lastContextUsedTokens = 0;
    this.lastCachedProvider = undefined;
    this.lastCachedModel = undefined;
    this.coordinatorGuard.markReplied();
    this.toolExecutor.clearCache();
    this.publish();
  }

  steer(instruction: string): void {
    const clean = instruction.trim();
    if (!clean) return;
    this.pendingSteer = clean;
    this.coordinatorGuard.incrementRevision();
    if (this.threadQueue && this.activeTurnId) {
      void this.threadQueue.submitInput({ text: clean, immediate: true }).catch(() => {});
    }
    this.messages.push({
      id: crypto.randomUUID(),
      role: "user",
      text: `[Steer] ${this.pendingSteer}`,
      timestamp: Date.now(),
    });
    this.publish();
  }

  stop(): void {
    if (this.activeTurnId) {
      cancelTurnOperations([this.activeTurnId]);
    }
    if (this.activeAbort) {
      this.activeAbort.abort(new DOMException("Stopped by user", "AbortError"));
      this.activeAbort = null;
    }
    if (this.threadQueue) {
      void this.threadQueue.stopAll().catch(() => {});
    }
    this.status = "idle";
    for (const tab of this.tabPool.listTabs()) {
      if (tab.pageControl.kind === "agent") {
        tab.releaseAgentDrive();
      }
    }
    this.publish();
  }

  async sendUserMessage(
    prompt: string,
    explicitTabId?: string | null,
    runOpts?: SendMessageRunOptions,
  ): Promise<void> {
    const trimmed = prompt.trim();
    if (!trimmed) return;
    const cmd = trimmed.toLowerCase();
    if (cmd === "/stop") {
      this.stop();
      return;
    }
    if (cmd === "/clear") {
      this.clearSession();
      return;
    }
    if (cmd === "/tasks" || cmd === "/status") {
      if (cmd === "/tasks" && this.tasks?.read && !this.threadQueue) {
        const list = await this.tasks.read(this.sessionId);
        this.messages.push({
          id: crypto.randomUUID(),
          role: "system",
          text: `Open tasks: ${list.length}${list.length ? ` (${list.map((t) => t.title).join(", ")})` : ""}`,
          timestamp: Date.now(),
        });
        this.publish();
        return;
      }
      if (this.threadQueue) {
        const res = await this.threadQueue.submitInput({ text: trimmed });
        if (res.kind === "slash") {
          const summary =
            res.command === "/tasks"
              ? `Open/recent tasks: ${res.tasks?.length ?? 0}`
              : `Active turns: ${res.activeTurnCount ?? 0}, Queued turns: ${res.queuedTurnCount ?? 0}`;
          this.messages.push({
            id: crypto.randomUUID(),
            role: "system",
            text: summary,
            timestamp: Date.now(),
          });
          this.publish();
        }
      }
      return;
    }
    if (this.activeAbort) {
      this.steer(trimmed);
      return;
    }

    this.error = undefined;
    this.status = "running";
    const userMsgId = crypto.randomUUID();
    const turnId = crypto.randomUUID();
    const userTimestamp = Date.now();
    this.coordinatorGuard.incrementRevision([userMsgId]);
    this.messages.push({
      id: userMsgId,
      role: "user",
      text: trimmed,
      timestamp: userTimestamp,
    });
    this.persistSqlMessage({
      id: userMsgId,
      role: "user",
      text: trimmed,
      turnId,
      createdAt: userTimestamp,
    });
    this.publish();

    const controller = new AbortController();
    this.activeAbort = controller;
    this.activeTurnId = turnId;

    try {
      const settings = this.getSettings();
      const targetTabId = explicitTabId ?? this.tabPool.getActiveTabId();

      if (isCliAgentProvider(settings.ai.provider)) {
        const preset = CLI_AGENT_PRESETS[settings.ai.provider];
        const ctx = await this.buildPromptContext(targetTabId, controller.signal);
        const liveMsg: ChatMessageView = {
          id: crypto.randomUUID(),
          role: "assistant",
          text: "",
          modelUsed: settings.ai.model || preset.defaultModel,
          streaming: true,
          timestamp: Date.now(),
        };
        this.messages.push(liveMsg);
        this.publish();
        let lastPush = 0;
        const reply = await this.claudeAcp.runPrompt({
          agentProvider: settings.ai.provider,
          executablePath:
            settings.ai.cliExecutablePath || settings.ai.claudeExecutablePath,
          model: settings.ai.model,
          effort: settings.ai.effort,
          apiKey: settings.ai.apiKey,
          prompt: `${ctx.systemText}\n${ctx.ownerContextText}\n${ctx.dynamicSystemSuffix}\n\nUser request:\n${trimmed}`,
          tools: AGENT_TOOL_DEFINITIONS,
          streamEvents: true,
          onDelta: (delta) => {
            liveMsg.text += delta;
            const now = Date.now();
            if (now - lastPush >= 60) {
              lastPush = now;
              this.publish();
            }
          },
          signal: controller.signal,
        });
        liveMsg.text = reply;
        liveMsg.streaming = false;
        this.persistSqlMessage({
          id: liveMsg.id,
          role: "assistant",
          text: liveMsg.text,
          turnId,
          createdAt: liveMsg.timestamp,
        });
        this.publish();
        return;
      }

      if (
        !settings.ai.apiKey.trim() &&
        settings.ai.provider !== "ollama" &&
        settings.ai.provider !== "compatible"
      ) {
        this.messages.push({
          id: crypto.randomUUID(),
          role: "assistant",
          text:
            `No API key configured for provider "${settings.ai.provider}". Open Settings (browzzer://settings) or click the key icon in the AI sidebar to add your API key — or switch to Ollama for local zero-key inference.\n\n` +
            `Tip: While configured without a key, you can still use all tabs, workspaces, adblocker, downloads, history, and Take Over / Hand Back controls.`,
          timestamp: Date.now(),
        });
        return;
      }

      await withTurnCancellation(
        turnId,
        (cancelSignal) => this.runToolLoop(settings.ai, targetTabId, cancelSignal, trimmed, runOpts),
        controller.signal,
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        this.messages.push({
          id: crypto.randomUUID(),
          role: "system",
          text: "Agent turn stopped.",
          timestamp: Date.now(),
        });
      } else {
        this.error = err instanceof Error ? err.message : String(err);
        this.status = "error";
        this.messages.push({
          id: crypto.randomUUID(),
          role: "system",
          text: `AI error: ${this.error}`,
          timestamp: Date.now(),
        });
      }
    } finally {
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
      if (this.activeTurnId === turnId) {
        this.activeTurnId = null;
      }
      if (
        this.database &&
        !this.database.isClosed() &&
        !this.threadQueue?.getActiveLease(turnId)
      ) {
        try {
          const finalTurnStatus = controller.signal.aborted
            ? "cancelled"
            : this.status === "error"
              ? "failed"
              : "succeeded";
          this.database.primary.run(
            `UPDATE turns
             SET status = ?, finished_at = COALESCE(finished_at, ?)
             WHERE id = ? AND owner_id = 'owner-local' AND status = 'running'`,
            finalTurnStatus,
            new Date().toISOString(),
            turnId,
          );
        } catch {
          // Non-fatal turn status cleanup.
        }
      }
      if (this.status !== "error") {
        this.status = "idle";
      }
      this.publish();
    }
  }

  private async runToolLoop(
    ai: AiProviderConfig,
    focusTabId: string | null,
    signal: AbortSignal,
    userPromptText?: string,
    runOpts?: SendMessageRunOptions,
  ): Promise<void> {
    const scratchConversation: TimestampedConversationTurn[] = [];
    const toolProgress = createToolProgress(5);
    let handedOffToTask = false;
    let deliveredFinalMessage = false;
    let hasCommittedSideEffect = false;
    let readOnlyRetries = 0;
    const now = Date.now();
    const spec = resolveModelSpec(ai);
    const coldTurnBoundary =
      now - this.lastActivityAt >= WARM_CACHE_MS ||
      this.lastCachedProvider !== ai.provider ||
      this.lastCachedModel !== spec.id;
    if (coldTurnBoundary) {
      this.requestStartedAt = now;
    }
    this.lastCachedProvider = ai.provider;
    this.lastCachedModel = spec.id;

    for (const msg of this.messages) {
      if (msg.role === "user" || msg.role === "assistant") {
        scratchConversation.push({
          role: msg.role,
          text: msg.text,
          timestamp: msg.timestamp,
        });
      }
    }

    const latestInstruction =
      userPromptText ??
      ([...scratchConversation].reverse().find((m) => m.role === "user")?.text || "");

    for (let step = 0; step < MAX_AGENT_STEPS; step++) {
      if (signal.aborted) break;
      const ctx = await this.buildPromptContext(focusTabId, signal, ai, {
        prompt: latestInstruction,
        step,
        scheduleCache: runOpts?.scheduleCache,
        observerSources: runOpts?.observerSources,
        memoryBrief: runOpts?.memoryBrief,
        proactivity: runOpts?.proactivity,
      });
      if (ctx.activeScreenshotBase64 && scratchConversation.length > 0) {
        const lastUser = [...scratchConversation].reverse().find((m) => m.role === "user");
        if (lastUser && !lastUser.screenshotBase64) {
          lastUser.screenshotBase64 = ctx.activeScreenshotBase64;
        }
      }

      if (this.pendingSteer) {
        scratchConversation.push({
          role: "user",
          text: `Live steering instruction from user: ${this.pendingSteer}`,
          timestamp: Date.now(),
        });
        this.pendingSteer = null;
      }

      const closedTurns = closeInterruptedConversationTurns(scratchConversation);
      // Always apply earlierResults(requestStartedAt) so the pruned prefix never re-expands on warm steps
      const timePruned = pruneEarlierResults(closedTurns, this.requestStartedAt).turns;
      const { turns: prunedTurns } = pruneRecentImages(timePruned);
      this.lastActivityAt = Date.now();

      const assistantMsg: ChatMessageView = {
        id: crypto.randomUUID(),
        role: "assistant",
        text: "",
        streaming: true,
        timestamp: Date.now(),
      };
      this.messages.push(assistantMsg);
      this.publish();

      let lastStreamPush = 0;
      let modelReply: ModelTurnResponse;
      try {
        modelReply = await this.callProvider(
          ai,
          ctx.systemText,
          ctx.ownerContextText,
          ctx.dynamicSystemSuffix,
          prunedTurns,
          signal,
          {
            stableCache: ctx.stableCache,
            moveOwnerFirst: ctx.moveOwnerFirst,
            onTextDelta: (accumulated) => {
              assistantMsg.text = accumulated;
              const now = Date.now();
              if (now - lastStreamPush >= 60) {
                lastStreamPush = now;
                this.publish();
              }
            },
            onThinkingDelta: (accumulatedThinking) => {
              assistantMsg.thinkingText = accumulatedThinking;
              const now = Date.now();
              if (now - lastStreamPush >= 90) {
                lastStreamPush = now;
                this.publish();
              }
            },
          },
        );
      } catch (err) {
        const idx = this.messages.indexOf(assistantMsg);
        if (idx !== -1 && !assistantMsg.text && !assistantMsg.toolCalls?.length) {
          this.messages.splice(idx, 1);
          this.publish();
        } else {
          assistantMsg.streaming = false;
        }

        const failure = modelFailure(err instanceof Error ? err.message : String(err));
        const isTransient =
          failure.kind === "rate_limited" ||
          failure.kind === "timeout" ||
          failure.kind === "unavailable";

        if (isTransient && !hasCommittedSideEffect && !signal.aborted && !assistantMsg.text) {
          const activeTurnId = this.activeTurnId;
          const activeLease = activeTurnId ? this.threadQueue?.getActiveLease(activeTurnId) : undefined;
          if (this.database && !this.database.isClosed() && activeTurnId && activeLease) {
            const requeued = this.database.transactionSync((tx) =>
              requeueReadOnlyTurnFenced(tx, {
                turnId: activeTurnId,
                threadId: this.sessionId,
                fenceToken: activeLease.fenceToken,
              }),
            );
            if (requeued) {
              this.threadQueue?.reconcileQueuedTurns();
              return;
            }
          }
          if (readOnlyRetries < 1) {
            readOnlyRetries += 1;
            const waitMs = runOpts?.retryDelayMs ?? Math.min(250, TURN_READ_ONLY_RETRY_DELAY_MS);
            if (waitMs > 0) {
              await delayAbortable(waitMs, signal);
            }
            step -= 1;
            continue;
          }
        }
        throw err;
      }

      ctx.commitMemory?.();
      assistantMsg.streaming = false;
      assistantMsg.modelUsed = modelReply.model ?? ai.model;
      assistantMsg.thinkingText = modelReply.thinkingText;

      if (modelReply.text.trim().length > 0) {
        this.coordinatorGuard.markReplied();
      }

      if (modelReply.toolCalls.length === 0) {
        const suppressDuplicateHandoff =
          handedOffToTask &&
          !deliveredFinalMessage &&
          this.coordinatorGuard.shouldSuppressOutput();
        if (suppressDuplicateHandoff) {
          const idx = this.messages.indexOf(assistantMsg);
          if (idx !== -1) {
            this.messages.splice(idx, 1);
          }
          this.publish();
          return;
        }
        assistantMsg.text = modelReply.text || "(Done)";
        this.coordinatorGuard.markReplied();
        if (this.activeTurnId && this.tasks instanceof TaskCoordinator) {
          this.tasks.settleTurn(this.activeTurnId, assistantMsg.text, assistantMsg.id);
        }
        this.persistSqlMessage({
          id: assistantMsg.id,
          role: "assistant",
          text: assistantMsg.text,
          turnId: this.activeTurnId ?? undefined,
          createdAt: assistantMsg.timestamp,
        });
        this.publish();
        return;
      }

      const toolLogs: ToolCallLog[] = modelReply.toolCalls.map((tc) => ({
        id: tc.id,
        name: tc.name,
        input: tc.input,
        status: "running",
        startedAt: Date.now(),
      }));

      assistantMsg.text = modelReply.text;
      assistantMsg.toolCalls = toolLogs;
      this.publish();

      scratchConversation.push({
        role: "assistant",
        text: modelReply.text,
        provider: modelReply.provider,
        model: modelReply.model,
        toolCalls: modelReply.toolCalls,
        rawGeminiParts: modelReply.rawGeminiParts,
      });

      const resultsForModel: Array<{
        id: string;
        name: string;
        output: string;
        isError?: boolean;
      }> = [];
      let latestShot: string | undefined;

      const primarySpec = resolveModelSpec(ai);
      const baseBudget = modelContext(primarySpec);
      const remainingRoom =
        this.lastContextUsedTokens > 0
          ? Math.max(
              0,
              baseBudget.model.contextWindow - baseBudget.margin - this.lastContextUsedTokens,
            )
          : undefined;
      const parallelCalls = Math.max(1, modelReply.toolCalls.length);
      const parallelBudget = modelContext(
        primarySpec,
        undefined,
        parallelCalls,
        remainingRoom,
      );
      const previewBudget =
        remainingRoom !== undefined
          ? Math.max(
              120,
              Math.floor(
                Math.min(parallelBudget.toolOutput.previewCharacters, remainingRoom * 3) /
                  parallelCalls,
              ),
            )
          : Math.floor(parallelBudget.toolOutput.previewCharacters / parallelCalls);

      const stepAdmissions = new StepAdmissions(signal);
      const batchOutcomes: ToolBatchOutcome[] = [];
      const activeTurnId = this.activeTurnId ?? undefined;

      const executeSingleCall = async (i: number) => {
        if (signal.aborted) {
          return {
            id: modelReply.toolCalls[i]!.id,
            name: modelReply.toolCalls[i]!.name,
            output: "Tool call cancelled.",
            isError: true,
          };
        }
        const tc = modelReply.toolCalls[i]!;
        const isTakeoverTool =
          tc.name === "tab_request_takeover" ||
          tc.name === "tab_request_sign_in" ||
          tc.name === "tab_request_payment" ||
          tc.name === "ask_user";
        if (isTakeoverTool) {
          this.status = "waiting_user";
          toolLogs[i].status = "waiting_feedback";
          this.publish();
        }

        let out: { output: string; isError?: boolean; screenshotBase64?: string };
        if (!READ_ONLY_TURN_TOOLS.has(tc.name)) {
          hasCommittedSideEffect = true;
        }
        try {
          this.coordinatorGuard.assertToolAllowed(tc.name);
          out = await stepAdmissions.run(async (admittedSignal) => {
            const res = await this.toolExecutor.execute({
              toolCallId: tc.id,
              sessionId: this.sessionId,
              name: tc.name,
              input: tc.input,
              turnId: activeTurnId,
              threadId: this.sessionId,
              priorText: modelReply.text,
              priorHandoff: handedOffToTask,
              flattenPresentationOnRetry: toolProgress.rejected(tc.name),
              onDeliverMessage: (delivery) => {
                if (delivery.text) {
                  assistantMsg.text = delivery.text;
                  this.persistSqlMessage({
                    id: crypto.randomUUID(),
                    role: "assistant",
                    text: delivery.text,
                    turnId: activeTurnId,
                    createdAt: Date.now(),
                  });
                }
                if (delivery.intent === "final") {
                  deliveredFinalMessage = true;
                  this.coordinatorGuard.markReplied();
                } else if (delivery.intent === "update") {
                  this.coordinatorGuard.markReplied();
                }
              },
              signal: admittedSignal,
            });
            return res;
          });
          if (
            tc.name === "task" &&
            !out.isError &&
            (tc.input?.action === "start" || tc.input?.action === "reply")
          ) {
            handedOffToTask = true;
            this.coordinatorGuard.markTaskStarted();
            this.coordinatorGuard.markReplied();
          }
        } catch (err) {
          if (err instanceof CoordinatorHandoffLockedError || err instanceof AdmissionPausedError) {
            out = { output: err.message, isError: true };
          } else {
            throw err;
          }
        }

        batchOutcomes.push({
          name: tc.name,
          ...(out.isError ? { error: out.output } : {}),
        });

        const spilled = await this.contextOutput
          .spillIfOversized({
            toolName: tc.name,
            text: out.output,
            maxBytes: parallelBudget.toolOutput.maxBytes,
            maxTokens: parallelBudget.toolOutput.maxTokens,
            previewCharacters: previewBudget,
            isError: out.isError,
            signal,
          })
          .catch(() => ({ text: out.output, spilled: false }));

        this.status = "running";
        toolLogs[i].status = out.isError ? "error" : "complete";
        toolLogs[i].output = out.output.slice(0, 600);
        toolLogs[i].finishedAt = Date.now();
        if (out.screenshotBase64) {
          latestShot = out.screenshotBase64;
          assistantMsg.screenshotPreview = `data:image/jpeg;base64,${out.screenshotBase64}`;
        }
        this.publish();

        const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const timeHint = localResultTimes([spilled.text], localTimeZone, true);
        const enrichedOutput = timeHint ? `${spilled.text}\n${timeHint}` : spilled.text;

        return {
          id: tc.id,
          name: tc.name,
          output: enrichedOutput,
          isError: out.isError,
        };
      };

      const hasCoordinatorTaskCall = modelReply.toolCalls.some((tc) => tc.name === "task");
      if (hasCoordinatorTaskCall || modelReply.toolCalls.length === 1) {
        for (let i = 0; i < modelReply.toolCalls.length; i++) {
          resultsForModel.push(await executeSingleCall(i));
        }
      } else {
        const parallelResults = await Promise.all(
          modelReply.toolCalls.map((_tc, i) => executeSingleCall(i)),
        );
        resultsForModel.push(...parallelResults);
      }

      if (toolProgress.stopped(batchOutcomes)) {
        const breakerErr = toolProgress.failure(redactSensitiveUrlParams);
        if (breakerErr) {
          throw breakerErr;
        }
      }

      scratchConversation.push({
        role: "user",
        text: "Tool execution results attached.",
        toolResults: resultsForModel,
        screenshotBase64: latestShot,
        timestamp: Date.now(),
      });

      const reserveThreshold = Math.max(
        baseBudget.margin,
        baseBudget.model.contextWindow - baseBudget.compaction.reserveTokens,
      );
      const needsCompaction =
        isContextExhausted({
          contextWindow: baseBudget.model.contextWindow,
          margin: baseBudget.margin,
          usage: modelReply.usage,
          stopReason: modelReply.stopReason,
        }) || this.lastContextUsedTokens >= reserveThreshold;
      if (needsCompaction && scratchConversation.length > 4) {
        await this.compactScratchConversation(scratchConversation, signal);
      }

      this.persistConversationCheckpoint(scratchConversation);
    }
    if (scratchConversation.length > 0) {
      this.persistConversationCheckpoint(scratchConversation);
    }
  }

  /**
   * 3-Layer Cache-Friendly Prompt Assembler + Active-Tab Injector.
   * Layer 1 (`systemText`) stays invariant per session/model; Layer 2 (`ownerContextText`)
   * gets its own incremental cache breakpoint; Layer 3 (`dynamicSystemSuffix`) holds
   * per-turn volatile browser state (`<browser_context>`, `<active_tab>`, rate notices).
   */
  private async buildPromptContext(
    tabId: string | null,
    signal?: AbortSignal,
    aiConfig?: AiProviderConfig,
    opts?: {
      prompt?: string;
      step?: number;
      taskContext?: PromptContextInput["taskContext"];
      background?: boolean;
      scheduleCache?: "short" | "long";
      observerSources?: string;
      memoryBrief?: MemoryBrief;
      proactivity?: PromptContextInput["proactivity"];
    },
  ): Promise<{
    systemText: string;
    ownerContextText: string;
    dynamicSystemSuffix: string;
    activeScreenshotBase64?: string;
    stableCache?: { owner?: string; stable?: string[] };
    moveOwnerFirst?: boolean;
    commitMemory?: () => void;
  }> {
    const activeAi = aiConfig ?? this.getSettings().ai;
    const spec = resolveModelSpec(activeAi);
    const { compact } = modelContext(spec);
    const layer1System = systemPrompt({
      compact,
      task: opts?.taskContext,
      background: opts?.background,
    });

    const stepNum = opts?.step ?? 0;
    const rawPrompt = opts?.prompt ?? "";
    let taskEntries: PromptTaskEntry[] = [];
    if (this.tasks?.read) {
      const records = await this.tasks.read().catch(() => []);
      taskEntries = records.map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        result: t.result,
        updatedAt: new Date().toISOString(),
        closedAt: t.state !== "open" ? new Date().toISOString() : null,
      }));
    }

    let resolvedBrief = opts?.memoryBrief;
    if (!resolvedBrief && this.recallMemory && stepNum === 0 && rawPrompt.trim()) {
      resolvedBrief =
        (await this.recallMemory(rawPrompt, this.sessionId, signal).catch(() => null)) ?? undefined;
    }
    const preparedMemory = resolvedBrief
      ? this.preparePromptMemory(resolvedBrief, "reuse")
      : undefined;

    const historyItems: PromptContextInput["history"] = this.messages
      .slice(-16)
      .filter((m) => m.role === "user" || m.role === "assistant")
      .map((m) => ({
        role: m.role,
        text: m.text,
        createdAt: new Date(m.timestamp).toISOString(),
      }));

    const promptInput: PromptContextInput = {
      prompt: rawPrompt,
      threadId: this.sessionId,
      taskContext: opts?.taskContext,
      background: opts?.background,
      scheduleCache: opts?.scheduleCache,
      channel: "desktop",
      runtimeHost: "desktop",
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      tasks: taskEntries,
      memoryBrief: preparedMemory?.brief,
      proactivity: opts?.proactivity,
      history: historyItems,
    };

    const layer2Owner = compact
      ? compactOwnerContext(promptInput)
      : ownerContext(promptInput);

    let stableCache: { owner?: string; stable?: string[] } | undefined;
    let moveOwnerFirst = false;
    let requestEnvelopeText = "";

    const nowIso = new Date().toISOString();
    if (opts?.observerSources !== undefined || opts?.proactivity) {
      const obs = observerInstruction(promptInput, false, nowIso, opts?.observerSources);
      requestEnvelopeText = obs.text;
      stableCache = { owner: layer2Owner, stable: obs.stable };
      moveOwnerFirst = true;
    } else if (opts?.scheduleCache === "long" || opts?.background) {
      const sched = scheduledInstruction(promptInput, false, new Set(), nowIso);
      requestEnvelopeText = sched.text;
      stableCache = { owner: layer2Owner, stable: sched.stable };
      moveOwnerFirst = true;
    } else if (stepNum === 0 && (rawPrompt || taskEntries.length > 0 || preparedMemory)) {
      const parts = requestParts(promptInput, false);
      requestEnvelopeText = firstInstruction(promptInput, false);
      const stablePrefix = `${parts.preamble}${JSON.stringify(parts.stable).slice(0, -1)}`;
      stableCache = { owner: layer2Owner, stable: [stablePrefix] };
      moveOwnerFirst = Boolean(layer2Owner);
    }

    const tabs = this.tabPool.listTabs().map((t) => {
      const s = t.getSnapshot();
      return `- ${t.id}${t.id === tabId ? " [ACTIVE]" : ""}: "${s.title}" | ${redactSensitiveUrlParams(s.url)} | mode=${s.effectiveMode}`;
    });

    const dynamicParts = [
      ...(requestEnvelopeText ? [requestEnvelopeText] : []),
      `<browser_context>`,
      `Current local time: ${nowIso}`,
      `Open tabs:\n${tabs.join("\n")}`,
      `</browser_context>`,
    ];

    const rateXml = this.rateLimiter.getPendingNoticesXml();
    if (rateXml) dynamicParts.push(rateXml);

    let activeScreenshotBase64: string | undefined;
    if (tabId && this.getSettings().ai.includeActiveTabScreenshot) {
      const tab = this.tabPool.getTab(tabId);
      if (tab && !tab.isInternalPage() && tab.pageControl.kind === "agent") {
        const read = await tab.agentDOM.readPage(true, signal).catch(() => null);
        if (read) {
          activeScreenshotBase64 = read.screenshotBase64;
          dynamicParts.push(
            `<active_tab tabId="${tab.id}" url="${redactSensitiveUrlParams(read.url)}">\n` +
              wrapUntrusted("focused_element", JSON.stringify(read.focusedElement ?? null)) +
              `\n</active_tab>`,
          );
        }
      }
    }

    return {
      systemText: layer1System,
      ownerContextText: layer2Owner,
      dynamicSystemSuffix: dynamicParts.join("\n"),
      activeScreenshotBase64,
      stableCache,
      moveOwnerFirst,
      commitMemory: preparedMemory?.commit,
    };
  }

  /**
   * Compacts older turns in `scratchConversation` when token usage approaches
   * `contextWindow - compaction.reserveTokens` or hits `length`/`max_tokens`,
   * preserving the latest 4 turns and never splitting a tool call/result boundary.
   */
  private async compactScratchConversation(
    scratchConversation: TimestampedConversationTurn[],
    signal: AbortSignal,
  ): Promise<boolean> {
    if (scratchConversation.length <= 4) return false;
    let splitAt = scratchConversation.length - 4;
    // Keep any toolResults turn paired with its preceding assistant toolCall turn
    while (
      splitAt > 1 &&
      Boolean(scratchConversation[splitAt]?.toolResults?.length)
    ) {
      splitAt -= 1;
    }
    if (splitAt <= 0) return false;

    const head = scratchConversation.slice(0, splitAt);
    const tail = scratchConversation.slice(splitAt);
    const digestSource = head
      .map((t, i) => {
        const prefix = `${i + 1}. [${t.role}] `;
        if (t.toolResults?.length) {
          return (
            prefix +
            t.toolResults
              .map((r) => `${r.name}: ${r.output.slice(0, 240)}`)
              .join(" | ")
          );
        }
        return prefix + t.text.slice(0, 400);
      })
      .join("\n")
      .slice(0, 12_000);

    let summaryText = "";
    try {
      const compactReply = await this.runFastUtilityTurn({
        purpose: "compaction",
        systemText:
          "Summarize earlier agent browser steps concisely, keeping URLs, extracted facts, IDs, failures, and remaining user goals.",
        prompt: digestSource,
        signal,
      });
      summaryText = compactReply.text.trim();
    } catch {
      summaryText = "";
    }
    if (!summaryText) {
      summaryText = digestSource.slice(0, 1800);
    }

    const compactedTurn: TimestampedConversationTurn = {
      role: "user",
      text: `<compacted_history compactedTurns="${head.length}">\n${summaryText}\n</compacted_history>`,
      timestamp: head[0]?.timestamp ?? Date.now(),
    };
    scratchConversation.splice(0, scratchConversation.length, compactedTurn, ...tail);
    this.lastContextUsedTokens = Math.min(
      this.lastContextUsedTokens,
      estimateConversationTokens("", scratchConversation),
    );
    return true;
  }

  /**
   * Executes a lightweight background/delegate/compaction turn using `fastModel` (if set)
   * and `lighterEffort()` (clamping compaction explicitly to `'off'`).
   */
  async runFastUtilityTurn(opts: {
    prompt: string;
    systemText?: string;
    purpose?: "background" | "delegate" | "compaction";
    signal?: AbortSignal;
  }): Promise<ModelTurnResponse> {
    const ai = this.getSettings().ai;
    const modelId = ai.fastModel?.trim() || ai.model;
    const spec = resolveModelSpec({ ...ai, model: modelId });
    const effort = lighterEffort(
      spec.efforts,
      ai.effort ?? "medium",
      opts.purpose ?? "background",
    );
    return this.callProvider(
      { ...ai, model: modelId, effort, backups: [] },
      opts.systemText ?? "You are a fast utility assistant.",
      undefined,
      undefined,
      [{ role: "user", text: opts.prompt }],
      opts.signal ?? new AbortController().signal,
    );
  }

  private async callProvider(
    ai: AiProviderConfig,
    systemText: string,
    ownerContextText: string | undefined,
    dynamicSystemSuffix: string | undefined,
    turns: ConversationTurn[],
    signal: AbortSignal,
    callbacks?: {
      onTextDelta?: (accumulatedText: string, delta: string) => void;
      onThinkingDelta?: (accumulatedThinking: string, delta: string) => void;
      stableCache?: { owner?: string; stable?: string[] };
      moveOwnerFirst?: boolean;
    },
  ): Promise<ModelTurnResponse> {
    const startedAt = new Date().toISOString();
    const needsImages = turns.some((t) => Boolean(t.screenshotBase64));
    const fullSystem = [systemText, ownerContextText, dynamicSystemSuffix].filter(Boolean).join("\n");
    const estimatedTokens = estimateConversationTokens(fullSystem, turns);

    const promptCacheKey = threadPromptCacheKey(this.sessionId);
    const cacheRetention = cacheRetentionForIdle(this.lastActivityAt);

    const stream = streamWithFallback({
      ai,
      needsImages,
      estimatedTokens,
      cooldowns: this.cooldowns,
      signal,
      streamCandidate: async function* (candidate, attemptSignal) {
        let effectiveSpec = candidate.spec;
        if (candidate.config.provider === "ollama") {
          const base = candidate.config.baseUrl || candidate.spec.baseUrl || "http://127.0.0.1:11434";
          const cacheKey = `${base}:${candidate.spec.id}`;
          let probedCtx = aiLoopOllamaContextCacheGet(cacheKey, ollamaCache);
          if (probedCtx === undefined) {
            const caps = await probeOllamaCapabilities(base, candidate.spec.id, attemptSignal);
            if (caps.contextWindow) {
              ollamaCache.set(cacheKey, caps.contextWindow);
              probedCtx = caps.contextWindow;
            }
            if (caps.images !== undefined) {
              effectiveSpec = { ...effectiveSpec, images: caps.images };
            }
            if (caps.thinkingLevelMap) {
              effectiveSpec = {
                ...effectiveSpec,
                compat: { ...effectiveSpec.compat, thinkingLevelMap: caps.thinkingLevelMap },
              };
            }
          }
          if (probedCtx) {
            effectiveSpec = { ...effectiveSpec, contextWindow: probedCtx };
          }
        }
        yield* streamProviderTurn({
          ai: candidate.config,
          spec: effectiveSpec,
          systemText,
          ownerContextText,
          systemDynamicSuffix: dynamicSystemSuffix,
          cacheRetention,
          promptCacheKey,
          stableCache: callbacks?.stableCache,
          moveOwnerFirst: callbacks?.moveOwnerFirst,
          turns,
          tools: AGENT_TOOL_DEFINITIONS,
          signal: attemptSignal,
        });
      },
    });

    const ollamaCache = this.ollamaContextCache;
    function aiLoopOllamaContextCacheGet(key: string, cache: Map<string, number>) {
      return cache.get(key);
    }

    try {
      const result = await collectStreamedTurn(stream, callbacks);
      if (result.usage) {
        this.lastContextUsedTokens =
          result.usage.totalTokens ??
          result.usage.inputTokens +
            (result.usage.cacheReadTokens ?? 0) +
            (result.usage.cacheWriteTokens ?? 0) +
            result.usage.outputTokens;
      }
      if (this.traces?.active()) {
        this.traces.record({
          id: crypto.randomUUID(),
          name: "agent_turn",
          provider: result.provider ?? ai.provider,
          startedAt,
          endedAt: new Date().toISOString(),
          messages: turns,
          tools: AGENT_TOOL_DEFINITIONS.map((t) => t.name),
          output: { text: result.text, toolCalls: result.toolCalls },
          usage: {
            inputTokens: result.usage?.inputTokens ?? 0,
            outputTokens: result.usage?.outputTokens ?? 0,
            totalTokens: result.usage?.totalTokens ?? 0,
            cacheReadTokens: result.usage?.cacheReadTokens ?? 0,
            cacheWriteTokens: result.usage?.cacheWriteTokens ?? 0,
            costUsd: null,
          },
          metadata: {
            model: result.model ?? ai.model,
            effort: ai.effort ?? "medium",
            sessionId: this.sessionId,
            ...(this.activeTurnId ? { turnId: this.activeTurnId } : {}),
          },
        });
      }
      return result;
    } catch (err) {
      if (this.traces?.active()) {
        this.traces.record({
          id: crypto.randomUUID(),
          name: "agent_turn",
          provider: ai.provider,
          startedAt,
          endedAt: new Date().toISOString(),
          messages: turns,
          tools: AGENT_TOOL_DEFINITIONS.map((t) => t.name),
          output: null,
          error: err instanceof Error ? err.message : String(err),
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: null,
          },
          metadata: {
            model: ai.model,
            effort: ai.effort ?? "medium",
            sessionId: this.sessionId,
            ...(this.activeTurnId ? { turnId: this.activeTurnId } : {}),
          },
        });
      }
      throw err;
    }
  }

  private publish(): void {
    this.onStateChanged(this.getState());
  }
}
