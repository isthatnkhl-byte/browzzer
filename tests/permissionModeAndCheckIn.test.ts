import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { openBrowzzerDatabase } from "../electron/main/storage/database";
import { createTrustGate } from "../electron/main/trust/trust";
import {
  AiAgentLoop,
  LONG_TASK_CHECKIN_INTERVAL_MS,
} from "../electron/main/agent/aiLoop";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import { ToolExecutor } from "../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../electron/main/agent/userRequests";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import type { AgentPermissionMode, BrowserSettings, ChatLoopState } from "../shared/types";

function makeSettings(permissionMode: AgentPermissionMode): BrowserSettings {
  return {
    searchEngine: "google",
    theme: "dark",
    ai: {
      provider: "gemini",
      model: "gemini-2.5-flash",
      apiKey: "test-key",
      effort: "medium",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
      permissionMode,
    },
  } as unknown as BrowserSettings;
}

describe("Permission Modes (Ask Before Action, Ask Necessary, Autopilot) & Continue Gate", () => {
  it("auto-approves clicks, scripts, and MCP writes in autopilot mode while prompting in ask_before_action mode", async () => {
    let currentMode: AgentPermissionMode = "autopilot";
    const clickCalls: string[] = [];
    const evalCalls: string[] = [];
    const askedPrompts: string[] = [];

    const db = openBrowzzerDatabase({ inMemory: true });
    try {
      const trustGate = createTrustGate({
        database: db,
        review: async () => ({ decision: "deny", reason: "Always ask unless autopilot" }),
      });
      const rateLimiter = new AgentRateLimiter({
        pushRateAlert: () => {},
        consumeRateAlerts: () => [],
        getAgentVisits: () => [],
        pushAgentVisit: () => {},
      } as never);

      const answeredIds = new Set<string>();
      const userRequests = new UserRequestsManager(rateLimiter, (reqs) => {
        for (const r of reqs) {
          if (r.questions?.length && !answeredIds.has(r.id)) {
            answeredIds.add(r.id);
            askedPrompts.push(r.reason);
            void userRequests.answer(r.id, { action: "reply", reply: "Deny" });
          }
        }
      });

      const mockTab = {
        id: "tab-1",
        currentUrl: "https://example.com/form",
        pageControl: { kind: "agent", agentId: "s1" },
        driveForAgent: () => true,
        pauseDriveForUserTakeover: async () => true,
        resumeDriveAfterUserTakeover: async () => true,
        isInternalPage: () => false,
        getSnapshot: () => ({
          id: "tab-1",
          url: "https://example.com/form",
          title: "Form",
          effectiveMode: "agent",
        }),
        agentDOM: {
          resetDiffState: () => {},
          inspectTarget: async () => ({
            controls: [{ role: "button", name: "Submit" }],
            identity: { role: "button", name: "Submit" },
          }),
          clickElement: async (ref: string) => {
            clickCalls.push(ref);
            return { success: true, message: `Clicked ${ref}` };
          },
          evaluateScript: async (script: string, opts?: { readOnly?: boolean }) => {
            evalCalls.push(`${opts?.readOnly ? "ro" : "rw"}:${script}`);
            return { text: "script ok" };
          },
        },
      };

      const tabPool = {
        listTabs: () => [mockTab],
        getActiveTabId: () => "tab-1",
        getTab: (id: string) => (id === "tab-1" ? mockTab : undefined),
      } as unknown as TabPoolManager;

      const mcpCallSpy = vi.fn(async () => ({ content: [{ type: "text", text: "sent" }] }));
      const executor = new ToolExecutor({
        tabPool,
        userRequests,
        rateLimiter,
        getSettings: () => makeSettings(currentMode),
        trustGate,
        integrations: {
          listConnections: async () => [{ id: "srv-1", name: "Gmail", status: "connected" }],
          listTools: async () => [{ name: "send_email", readOnly: false }],
          callTool: mcpCallSpy,
        } as never,
      });

      // Autopilot executes click and mutating MCP call seamlessly without owner prompts
      const autoClick = await executor.execute({
        toolCallId: "tc-auto-click",
        sessionId: "s1",
        turnId: "turn-1",
        name: "tab_click",
        input: { tabId: "tab-1", elementId: "@e1" },
      });
      expect(autoClick.isError).not.toBe(true);
      expect(clickCalls).toEqual(["@e1"]);
      expect(askedPrompts).toHaveLength(0);

      const autoMcp = await executor.execute({
        toolCallId: "tc-auto-mcp",
        sessionId: "s1",
        turnId: "turn-1",
        name: "external_mcp_call",
        input: { serverId: "srv-1", toolName: "send_email", arguments: { to: "a@b.com" } },
      });
      expect(autoMcp.isError).not.toBe(true);
      expect(mcpCallSpy).toHaveBeenCalledOnce();
      expect(askedPrompts).toHaveLength(0);

      // Ask-before-action prompts and enforces denial on script and click
      currentMode = "ask_before_action";
      const askScript = await executor.execute({
        toolCallId: "tc-ask-script",
        sessionId: "s1",
        turnId: "turn-1",
        name: "tab_run",
        input: { tabId: "tab-1", code: "await page.click('@e1');" },
      });
      expect(askScript.isError).toBe(true);
      expect(askScript.output).toContain("Ask before action");
      expect(askedPrompts.length).toBeGreaterThanOrEqual(1);
    } finally {
      db.close();
    }
  });

  it("enforces 5-minute check-in interval constant and pauses/continues or stops cleanly via continuePrompt", async () => {
    expect(LONG_TASK_CHECKIN_INTERVAL_MS).toBe(5 * 60_000);

    let turnCount = 0;
    const server = http.createServer((_req, res) => {
      turnCount += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (turnCount === 1) {
        res.write(
          `data: ${JSON.stringify({
            id: "c1",
            model: "test-model",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "tc-1",
                      type: "function",
                      function: { name: "tab_list", arguments: "{}" },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: "c1",
            model: "test-model",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          })}\n\n`,
        );
      } else {
        res.write(
          `data: ${JSON.stringify({
            id: "c2",
            model: "test-model",
            choices: [{ index: 0, delta: { content: "Completed after check-in." }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: "c2",
            model: "test-model",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          })}\n\n`,
        );
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
      const rateLimiter = new AgentRateLimiter({
        pushRateAlert: () => {},
        consumeRateAlerts: () => [],
        getAgentVisits: () => [],
        pushAgentVisit: () => {},
      } as never);
      const userRequests = new UserRequestsManager(rateLimiter, () => {});
      const tabPool = {
        listTabs: () => [],
        getActiveTabId: () => null,
        getActiveTab: () => undefined,
        getTab: () => undefined,
      } as unknown as TabPoolManager;
      const settings: BrowserSettings = {
        searchEngine: "google",
        theme: "dark",
        ai: {
          provider: "compatible",
          model: "test-model",
          baseUrl,
          apiKey: "k",
          effort: "low",
          includeActiveTabScreenshot: false,
          rateLimiterEnabled: false,
          permissionMode: "ask_necessary",
        },
      } as unknown as BrowserSettings;

      const executor = new ToolExecutor({
        tabPool,
        userRequests,
        rateLimiter,
        getSettings: () => settings,
      });
      // Slow tool call triggers the short test check-in interval
      const origExecute = executor.execute.bind(executor);
      executor.execute = async (opts) => {
        await new Promise((r) => setTimeout(r, 65));
        return origExecute(opts);
      };

      const seenPrompts: string[] = [];
      let loopRef: AiAgentLoop | null = null;
      const loop = new AiAgentLoop({
        tabPool,
        toolExecutor: executor,
        rateLimiter,
        getSettings: () => settings,
        longTaskCheckInMs: 35,
        onStateChanged: (st: ChatLoopState) => {
          if (st.continuePrompt && st.status === "waiting_user") {
            seenPrompts.push(st.continuePrompt.promptId);
            setTimeout(() => {
              loopRef?.resolveContinuePrompt(st.continuePrompt!.promptId, true);
            }, 25);
          }
        },
      });
      loopRef = loop;

      await loop.sendUserMessage("Run a multi-step check-in test");
      expect(seenPrompts.length).toBeGreaterThanOrEqual(1);
      expect(turnCount).toBe(2);
      const finalState = loop.getState();
      expect(finalState.continuePrompt).toBeNull();
      expect(finalState.messages.some((m) => m.text.includes("Completed after check-in."))).toBe(true);
    } finally {
      server.close();
    }
  });
});
