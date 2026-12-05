import type { BrowserSettings } from "../../../shared/types";
import { pageIsProtected } from "../core/driveStateMachine";
import type { TabPoolManager, TabRuntime } from "../browser/tabManager";
import { assertSafeUrlForLLM, redactSensitiveUrlParams } from "../browser/urlUtils";
import type { AgentRateLimiter } from "./rateLimiter";
import type { UserRequestsManager } from "./userRequests";

export interface AgentToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface ToolExecutionOutput {
  output: string;
  isError?: boolean;
  screenshotBase64?: string;
}

export const AGENT_TOOL_DEFINITIONS: AgentToolDefinition[] = [
  {
    name: "tab_list",
    description: "List all open browser tabs with IDs, titles, URLs, and current control mode.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "tab_open",
    description: "Open a new browser tab at a given HTTPS/HTTP URL and claim AI drive control.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Target URL to open." },
        focus: { type: "boolean", description: "Whether to focus the new tab immediately." },
      },
      required: ["url"],
    },
  },
  {
    name: "tab_navigate",
    description: "Navigate an existing tab to a new URL, paced by the domain rate limiter.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        url: { type: "string" },
      },
      required: ["tabId", "url"],
    },
  },
  {
    name: "tab_focus",
    description: "Switch the visible active tab in the browser window.",
    parameters: {
      type: "object",
      properties: { tabId: { type: "string" } },
      required: ["tabId"],
    },
  },
  {
    name: "tab_close",
    description: "Close an existing tab by tabId.",
    parameters: {
      type: "object",
      properties: { tabId: { type: "string" } },
      required: ["tabId"],
    },
  },
  {
    name: "tab_read",
    description:
      "Read interactive DOM elements with bwz-ids, scroll offsets, focused element info, and a viewport screenshot.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        includeScreenshot: { type: "boolean" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_read_markdown",
    description:
      "Extract clean readable Markdown from the main article/body of a tab.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_find_by_text",
    description: "Search visible page text lines by substring or regex with surrounding context.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        text: { type: "string" },
        ignoreCase: { type: "boolean" },
      },
      required: ["tabId", "text"],
    },
  },
  {
    name: "tab_click",
    description: "Click an element by bwz-id (`elementId`) or by viewport coordinates (x, y).",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        x: { type: "number" },
        y: { type: "number" },
        doubleClick: { type: "boolean" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_hover",
    description: "Move pointer smoothly to an element (`elementId`) or (x, y) viewport coordinates.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        x: { type: "number" },
        y: { type: "number" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_type",
    description: "Type text into an input (`elementId`) or focused element. Never read passwords back.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        text: { type: "string" },
        replace: { type: "boolean" },
      },
      required: ["tabId", "text"],
    },
  },
  {
    name: "tab_select",
    description: "Select an option by value, label, or index on a <select> element (`elementId`).",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        option: { type: "string" },
      },
      required: ["tabId", "elementId", "option"],
    },
  },
  {
    name: "tab_scroll",
    description: "Smoothly scroll the viewport or a scrollable container (`elementId`) by deltaY pixels.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        deltaY: { type: "number" },
        elementId: { type: "string" },
      },
      required: ["tabId", "deltaY"],
    },
  },
  {
    name: "tab_request_takeover",
    description: "Hand control of a tab temporarily to the human user and wait until handed back.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        reason: { type: "string" },
      },
      required: ["tabId", "reason"],
    },
  },
  {
    name: "tab_request_sign_in",
    description:
      "Trigger a protected HTTPS sign-in takeover. Passwords & OTP inputs are wiped before hand-back.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        reason: { type: "string" },
      },
      required: ["tabId", "reason"],
    },
  },
  {
    name: "tab_request_payment",
    description:
      "Trigger a protected HTTPS payment takeover. Payment document is cleared to blank on hand-back.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        reason: { type: "string" },
      },
      required: ["tabId", "reason"],
    },
  },
  {
    name: "ask_user",
    description: "Ask the user a structured question with choices and pause attached tab automation.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        options: { type: "array", items: { type: "string" } },
        tabId: { type: "string" },
      },
      required: ["prompt"],
    },
  },
];

export function wrapUntrusted(tag: string, content: string): string {
  const safe = content.replace(/<\/?[a-zA-Z0-9_-]+>/g, (m) => m.replace("<", "&lt;"));
  return `<untrusted_${tag}>\n${safe}\n</untrusted_${tag}>`;
}

/**
 * Browzzer `executeTabBuiltin` + `ToolExecutor`:
 * Enforces URL safety, takeover protection (`pageIsProtected`), rate-limiting,
 * and idempotent tool-call caching per toolCallId.
 */
async function waitForTabReady(
  tab: TabRuntime,
  maxWaitMs = 4500,
  signal?: AbortSignal,
): Promise<void> {
  const wc = tab.view?.webContents;
  if (!wc || wc.isDestroyed() || !wc.isLoadingMainFrame()) return;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      wc.off("did-stop-loading", finish);
      wc.off("did-fail-load", finish);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, maxWaitMs);
    wc.once("did-stop-loading", finish);
    wc.once("did-fail-load", finish);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

export class ToolExecutor {
  private readonly tabPool: TabPoolManager;
  private readonly userRequests: UserRequestsManager;
  private readonly rateLimiter: AgentRateLimiter;
  private readonly getSettings: () => BrowserSettings;
  private readonly resultCache = new Map<string, ToolExecutionOutput>();

  constructor(opts: {
    tabPool: TabPoolManager;
    userRequests: UserRequestsManager;
    rateLimiter: AgentRateLimiter;
    getSettings: () => BrowserSettings;
  }) {
    this.tabPool = opts.tabPool;
    this.userRequests = opts.userRequests;
    this.rateLimiter = opts.rateLimiter;
    this.getSettings = opts.getSettings;
  }

  clearCache(): void {
    this.resultCache.clear();
  }

  async execute(opts: {
    toolCallId: string;
    sessionId: string;
    name: string;
    input: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<ToolExecutionOutput> {
    const cached = this.resultCache.get(opts.toolCallId);
    if (cached) return cached;

    const result = await this.executeInner(opts);
    if (!opts.signal?.aborted) {
      this.resultCache.set(opts.toolCallId, result);
    }
    return result;
  }

  private resolveControllableTab(
    tabId: string | undefined,
    sessionId: string,
  ): { ok: true; tab: TabRuntime } | { ok: false; error: string } {
    if (!tabId) return { ok: false, error: "tabId is required." };
    const tab = this.tabPool.getTab(tabId);
    if (!tab) return { ok: false, error: `Tab "${tabId}" not found.` };
    if (pageIsProtected(tab.pageControl)) {
      return {
        ok: false,
        error: `Tab "${tabId}" was taken over by the user. Wait for hand-back or pick another tab.`,
      };
    }
    const urlCheck = assertSafeUrlForLLM(tab.currentUrl);
    if (!urlCheck.ok) {
      return { ok: false, error: urlCheck.reason };
    }
    if (tab.pageControl.kind !== "agent" || tab.pageControl.agentId !== sessionId) {
      const claimed = tab.driveForAgent(sessionId, sessionId);
      if (!claimed) {
        return { ok: false, error: `Tab "${tabId}" is claimed by another agent or protected.` };
      }
    }
    return { ok: true, tab };
  }

  private async executeInner(opts: {
    toolCallId: string;
    sessionId: string;
    name: string;
    input: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<ToolExecutionOutput> {
    const { name, input, sessionId, signal } = opts;

    try {
      if (name === "tab_list") {
        const tabs = this.tabPool.listTabs();
        const activeId = this.tabPool.getActiveTabId();
        const lines = tabs.map((t, i) => {
          const snap = t.getSnapshot();
          const url = redactSensitiveUrlParams(snap.url);
          return `${i + 1}. ${t.id === activeId ? "* " : ""}[${t.id}] ${snap.title || "Untitled"} (${snap.effectiveMode}) -> ${url}`;
        });
        return { output: `${tabs.length} open tab(s):\n${lines.join("\n")}` };
      }

      if (name === "tab_open") {
        const url = String(input.url || "").trim();
        const check = assertSafeUrlForLLM(url);
        if (!check.ok) return { output: check.reason, isError: true };
        const rate = await this.rateLimiter.waitForTurn(
          check.normalized,
          this.getSettings().ai.rateLimiterEnabled,
          signal,
        );
        const tab = this.tabPool.createTab({
          url: check.normalized,
          focus: input.focus !== false,
          controlledByAgent: { sessionId, agentId: sessionId },
        });
        await waitForTabReady(tab, 4500, signal);
        return {
          output: `Opened tab ${tab.id} at ${redactSensitiveUrlParams(tab.currentUrl)}${rate.notice ? `\nNotice: ${rate.notice}` : ""}`,
        };
      }

      if (name === "tab_focus") {
        const tabId = String(input.tabId || "");
        const ok = this.tabPool.focusTab(tabId);
        return ok
          ? { output: `Focused tab ${tabId}` }
          : { output: `Tab ${tabId} not found`, isError: true };
      }

      if (name === "tab_close") {
        const tabId = String(input.tabId || "");
        const ok = await this.tabPool.closeTab(tabId);
        await this.userRequests.pageClosed(tabId);
        return ok
          ? { output: `Closed tab ${tabId}` }
          : { output: `Tab ${tabId} not found`, isError: true };
      }

      if (name === "tab_navigate") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const url = String(input.url || "").trim();
        const check = assertSafeUrlForLLM(url);
        if (!check.ok) return { output: check.reason, isError: true };
        const rate = await this.rateLimiter.waitForTurn(
          check.normalized,
          this.getSettings().ai.rateLimiterEnabled,
          signal,
        );
        this.tabPool.navigateTab(resolved.tab.id, check.normalized);
        await waitForTabReady(resolved.tab, 4500, signal);
        return {
          output: `Navigated ${resolved.tab.id} to ${redactSensitiveUrlParams(resolved.tab.currentUrl)}${rate.notice ? `\nNotice: ${rate.notice}` : ""}`,
        };
      }

      if (name === "tab_read") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        if (resolved.tab.isInternalPage()) {
          return {
            output: `Tab ${resolved.tab.id} is on internal page ${resolved.tab.currentUrl}. Open or navigate to an http/https URL to inspect live web content.`,
          };
        }
        const read = await resolved.tab.agentDOM.readPage(
          input.includeScreenshot !== false,
          signal,
        );
        const body = [
          `URL: ${redactSensitiveUrlParams(read.url)}`,
          `Title: ${read.title}`,
          `Viewport: ${read.viewport.width}x${read.viewport.height}`,
          `Interactive elements (${read.elements.length}):`,
          wrapUntrusted("interactive_elements", read.summaryLines.slice(0, 120).join("\n")),
          `Visible page text excerpt:`,
          wrapUntrusted("page_text", read.textSnippet.slice(0, 3000)),
        ].join("\n\n");
        return { output: body, screenshotBase64: read.screenshotBase64 };
      }

      if (name === "tab_read_markdown") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const md = await resolved.tab.extractMarkdown();
        return { output: wrapUntrusted("markdown", md) };
      }

      if (name === "tab_find_by_text") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const res = await resolved.tab.agentDOM.findByText(
          String(input.text || ""),
          { ignoreCase: input.ignoreCase !== false },
          signal,
        );
        return {
          output:
            res.matches.length === 0
              ? "No matches found."
              : wrapUntrusted(
                  "text_matches",
                  res.matches.map((m) => `L${m.index}: ${m.context}`).join("\n"),
                ),
        };
      }

      if (name === "tab_click") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const elementId = typeof input.elementId === "string" ? input.elementId : undefined;
        const clickRes = elementId
          ? await resolved.tab.agentDOM.clickElement(elementId, {
              doubleClick: Boolean(input.doubleClick),
              signal,
            })
          : await resolved.tab.agentDOM.clickAtAbsolute(
              Number(input.x),
              Number(input.y),
              { doubleClick: Boolean(input.doubleClick), signal },
            );
        return { output: clickRes.message, isError: !clickRes.success };
      }

      if (name === "tab_hover") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const res = await resolved.tab.agentDOM.hoverElement(
          {
            elementId: typeof input.elementId === "string" ? input.elementId : undefined,
            x: typeof input.x === "number" ? input.x : undefined,
            y: typeof input.y === "number" ? input.y : undefined,
          },
          signal,
        );
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_type") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const res = await resolved.tab.agentDOM.typeText(String(input.text ?? ""), {
          elementId: typeof input.elementId === "string" ? input.elementId : undefined,
          replace: Boolean(input.replace),
          signal,
        });
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_select") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const res = await resolved.tab.agentDOM.selectOption(
          String(input.elementId || ""),
          String(input.option ?? ""),
          signal,
        );
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_scroll") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const res = await resolved.tab.agentDOM.scrollSmooth(Number(input.deltaY || 400), {
          elementId: typeof input.elementId === "string" ? input.elementId : undefined,
          signal,
        });
        return { output: res.message, isError: !res.success };
      }

      if (
        name === "tab_request_takeover" ||
        name === "tab_request_sign_in" ||
        name === "tab_request_payment"
      ) {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const purpose =
          name === "tab_request_sign_in"
            ? "sign-in"
            : name === "tab_request_payment"
              ? "payment"
              : "handoff";
        this.tabPool.focusTab(resolved.tab.id);
        const outcome = await this.userRequests.requestPage({
          tab: resolved.tab,
          sessionId,
          toolCallId: opts.toolCallId,
          purpose,
          reason: String(input.reason || `Please complete ${purpose} and hand the tab back.`),
          signal,
        });
        return {
          output: `User takeover (${purpose}) finished with status: ${outcome.status}${outcome.reason ? ` (${outcome.reason})` : ""}`,
          isError: outcome.status === "failed",
        };
      }

      if (name === "ask_user") {
        const attached =
          typeof input.tabId === "string" ? this.tabPool.getTab(input.tabId) : undefined;
        const options = Array.isArray(input.options)
          ? input.options.map(String).filter(Boolean)
          : ["Continue", "Stop"];
        const res = await this.userRequests.requestQuestion({
          sessionId,
          toolCallId: opts.toolCallId,
          reason: String(input.prompt || "Need input to continue"),
          questions: [
            {
              id: "q1",
              prompt: String(input.prompt || "How would you like to proceed?"),
              options: options.length > 0 ? options : ["Continue", "Cancel"],
            },
          ],
          attachedTab: attached,
          signal,
        });
        return {
          output: `User question status=${res.status}${res.reply ? ` reply=${JSON.stringify(res.reply)}` : ""}`,
        };
      }

      return { output: `Unknown tool: ${name}`, isError: true };
    } catch (err) {
      return {
        output: err instanceof Error ? err.message : String(err),
        isError: true,
      };
    }
  }
}
