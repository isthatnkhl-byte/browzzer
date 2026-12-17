import { describe, expect, it } from "vitest";
import { openBrowzzerDatabase } from "../electron/main/storage/database";
import { WorkflowScriptsStore } from "../electron/main/agent/workflowScripts";
import { AiAgentLoop } from "../electron/main/agent/aiLoop";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import { ToolExecutor } from "../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../electron/main/agent/userRequests";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import type { BrowserSettings, ChatLoopState, ToolCallLog } from "../shared/types";
import {
  applySlashCommand,
  detectSlashCommand,
  expandAgentSkillPrompt,
  parseLeadingSlashCommand,
} from "../shared/agentSkills";
import { formatToolActionDisplay } from "../src/components/AgentTracePrimitives";

function makeMinimalSettings(): BrowserSettings {
  return {
    searchEngine: "google",
    homeUrl: "browzzer://home",
    theme: "dark",
    ai: {
      provider: "gemini",
      model: "gemini-2.5-flash",
      apiKey: "test-key",
      effort: "medium",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
    },
  } as unknown as BrowserSettings;
}

describe("Humanized Action Labels, Agent Skills / Commands & Single Live Preview", () => {
  it("formats raw tool names into crisp natural action labels with quoted targets", () => {
    const opened: ToolCallLog = {
      id: "t1",
      name: "tab_open",
      input: { url: "https://docs.github.com/en" },
      status: "complete",
      startedAt: 1000,
    };
    expect(formatToolActionDisplay(opened)).toEqual({
      label: "Opened tab",
      targetPill: "docs.github.com",
    });

    const readTab: ToolCallLog = {
      id: "t2",
      name: "tab_read",
      input: { tabId: "tab-1" },
      status: "running",
      startedAt: 1000,
    };
    expect(formatToolActionDisplay(readTab).label).toBe("Reading tab");

    const clickedNamed: ToolCallLog = {
      id: "t3",
      name: "tab_click",
      input: { name: "Continue to checkout" },
      status: "complete",
      startedAt: 1000,
    };
    expect(formatToolActionDisplay(clickedNamed)).toEqual({
      label: 'Clicked on "Continue to checkout"',
    });

    const clickedFromOutput: ToolCallLog = {
      id: "t4",
      name: "tab_click",
      input: { elementId: "@e14" },
      status: "complete",
      output: 'Clicked @e14 (button "Sign in")',
      startedAt: 1000,
    };
    expect(formatToolActionDisplay(clickedFromOutput)).toEqual({
      label: 'Clicked on "Sign in"',
    });

    const mcpCall: ToolCallLog = {
      id: "t5",
      name: "external_mcp_call",
      input: { serverId: "Gmail", toolName: "list_unread_messages" },
      status: "complete",
      startedAt: 1000,
    };
    expect(formatToolActionDisplay(mcpCall)).toEqual({
      label: "Used List unread messages",
      targetPill: "Gmail",
    });
  });

  it("detects, applies, and expands / slash agent skill commands accurately", () => {
    expect(detectSlashCommand("/sum", 4)).toEqual({ start: 0, end: 4, query: "sum" });
    expect(detectSlashCommand("https://example.com/pricing", 27)).toBeNull();

    const match = detectSlashCommand("/res", 4)!;
    expect(applySlashCommand("/res", match, "research")).toEqual({
      nextValue: "/research ",
      nextCursor: 10,
    });

    expect(parseLeadingSlashCommand("/summarize focus on pricing")).toEqual({
      command: "summarize",
      args: "focus on pricing",
    });

    const expanded = expandAgentSkillPrompt(
      {
        command: "daily-triage",
        name: "Daily Inbox Triage",
        promptTemplate: "Read unread messages and rank urgent items first.",
        kind: "skill",
      },
      "last 24h",
    );
    expect(expanded).toContain('command="/daily-triage"');
    expect(expanded).toContain("last 24h");
  });

  it("persists custom /command skills alongside workflow scripts in SQLite learned_skills", () => {
    const db = openBrowzzerDatabase({ inMemory: true });
    try {
      const store = new WorkflowScriptsStore({ database: db });
      const saved = store.savePromptSkill({
        name: "Release Checklist",
        command: "release-check",
        description: "Verify changelog, build badge, and open PRs.",
        promptTemplate: "Inspect open release PRs and summarize blockers.",
        category: "research",
        domain: "github.com",
      });
      expect(saved.command).toBe("release-check");

      store.saveScript({
        name: "Auto Fill Form",
        domain: "example.com",
        description: "Fills multi-page intake form.",
        code: "return await page.snapshot();",
      });

      const catalog = store.listAllSkillsCatalog("https://github.com/org/repo");
      expect(catalog.some((s) => s.command === "release-check" && !s.builtin)).toBe(true);
      expect(catalog.some((s) => s.command === "summarize" && s.builtin)).toBe(true);
      expect(store.listAllSkillsCatalog("https://example.com").some((s) => s.kind === "script")).toBe(true);

      expect(store.deleteSkillOrScript(saved.id)).toBe(true);
      expect(store.getPromptSkill("release-check")).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("handles /skills command directly and updates single liveTabPreview without per-message screenshot bloat", async () => {
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const mockTab = {
      id: "tab-live",
      currentUrl: "https://news.ycombinator.com/",
      pageControl: { kind: "agent", agentId: "s1" },
      driveForAgent: () => true,
      releaseAgentDrive: () => {},
      isInternalPage: () => false,
      getSnapshot: () => ({
        id: "tab-live",
        url: "https://news.ycombinator.com/",
        title: "Hacker News",
        effectiveMode: "agent",
      }),
      agentDOM: {
        captureScreenshotWithHiddenFallback: async () => ({
          base64: "AAAA",
          width: 800,
          height: 600,
        }),
      },
    };
    const tabPool = {
      listTabs: () => [mockTab],
      getActiveTabId: () => "tab-live",
      getActiveTab: () => mockTab,
      getTab: (id: string) => (id === "tab-live" ? mockTab : undefined),
    } as unknown as TabPoolManager;

    const states: ChatLoopState[] = [];
    const executor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: makeMinimalSettings,
    });
    const loop = new AiAgentLoop({
      tabPool,
      toolExecutor: executor,
      rateLimiter,
      getSettings: makeMinimalSettings,
      onStateChanged: (st) => states.push(st),
    });

    loop.saveAgentSkill({
      name: "HN Digest",
      command: "hn-digest",
      description: "Summarize top Hacker News threads.",
      promptTemplate: "Extract top 10 stories.",
    });

    await loop.sendUserMessage("/skills", "tab-live");
    const lastState = states[states.length - 1]!;
    const lastMsg = lastState.messages[lastState.messages.length - 1]!;
    expect(lastMsg.role).toBe("system");
    expect(lastMsg.text).toContain("/hn-digest");
    expect(lastMsg.text).toContain("/summarize");

    // Verify updateLiveTabPreview populates single top-level ChatLoopState.liveTabPreview cleanly
    (loop as unknown as { updateLiveTabPreview: (tab: unknown, b64: string) => void })
      .updateLiveTabPreview(mockTab, "SHOT_ONE");
    expect(loop.getState().liveTabPreview?.screenshotDataUrl).toBe("data:image/jpeg;base64,SHOT_ONE");
    (loop as unknown as { updateLiveTabPreview: (tab: unknown, b64: string) => void })
      .updateLiveTabPreview(mockTab, "SHOT_TWO");
    expect(loop.getState().liveTabPreview?.screenshotDataUrl).toBe("data:image/jpeg;base64,SHOT_TWO");
    expect(loop.getState().messages.every((m) => m.screenshotPreview === undefined)).toBe(true);
  });
});
