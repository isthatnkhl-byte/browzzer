import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ClaudeAcpHost,
  CLI_AGENT_PRESETS,
  extractCliStreamEvent,
  isCliAgentProvider,
} from "../electron/main/agent/claudeAcpHost";
import {
  defaultBaseUrlForProvider,
  defaultModelForProvider,
  resolveModelSpec,
} from "../electron/main/agent/modelCatalog";
import { collectStreamedTurn, streamProviderTurn } from "../electron/main/agent/models";
import {
  CLI_AGENT_BOT_PRESETS,
  getCliAgentBotMeta,
  isCliAgentProviderId,
} from "../shared/types";

describe("CLI Agent Bot Options (Antigravity, Claude, Codex, Gemini, OpenCode, Custom)", () => {
  it("registers all 6 CLI agent presets consistently across shared metadata and modelCatalog", () => {
    const ids = CLI_AGENT_BOT_PRESETS.map((p) => p.id);
    expect(ids).toEqual([
      "antigravity-cli",
      "claude-acp",
      "codex-cli",
      "gemini-cli",
      "opencode-cli",
      "custom-cli",
    ]);

    for (const meta of CLI_AGENT_BOT_PRESETS) {
      expect(isCliAgentProviderId(meta.id)).toBe(true);
      expect(isCliAgentProvider(meta.id)).toBe(true);
      expect(getCliAgentBotMeta(meta.id)?.label).toBe(CLI_AGENT_PRESETS[meta.id].label);
      expect(defaultBaseUrlForProvider(meta.id)).toBe("");
      expect(defaultModelForProvider(meta.id)).toBe(meta.defaultModel);

      const spec = resolveModelSpec({ provider: meta.id, model: "" });
      expect(spec.api).toBe(meta.id === "claude-acp" ? "claude-acp" : "cli-agent");
      expect(spec.id).toBe(meta.defaultModel);
    }
  });

  it("builds accurate non-interactive CLI args and guards against shell metacharacters", () => {
    const host = new ClaudeAcpHost();

    expect(
      host.buildCliArgs({
        agentProvider: "antigravity-cli",
        model: "gemini-2.5-pro",
        effort: "high",
        streamEvents: true,
        prompt: "Inspect page",
      }),
    ).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--model",
      "gemini-2.5-pro",
      "--effort",
      "high",
    ]);

    expect(
      host.buildCliArgs({
        agentProvider: "claude-acp",
        model: "claude-sonnet-4-5",
        streamEvents: true,
        mcpServer: { command: "node", args: ["mcp.js"] },
        prompt: "Inspect page",
      }),
    ).toEqual(
      expect.arrayContaining(["-p", "--output-format", "stream-json", "--verbose", "--mcp-config"]),
    );

    expect(
      host.buildCliArgs({
        agentProvider: "codex-cli",
        model: "gpt-5",
        streamEvents: true,
        prompt: "Analyze",
      }),
    ).toEqual([
      "exec",
      "-s",
      "read-only",
      "-a",
      "never",
      "--skip-git-repo-check",
      "--json",
      "-c",
      'model="gpt-5"',
      "-",
    ]);

    expect(
      host.buildCliArgs({
        agentProvider: "gemini-cli",
        model: "gemini-2.5-pro",
        streamEvents: true,
        prompt: "Summarize",
      }),
    ).toEqual(["-p", "", "--output-format", "stream-json", "--model", "gemini-2.5-pro"]);

    expect(
      host.buildCliArgs({
        agentProvider: "opencode-cli",
        model: "anthropic/claude-sonnet-4-5",
        streamEvents: true,
        prompt: "Review",
      }),
    ).toEqual(["run", "--auto", "--format", "json", "--model", "anthropic/claude-sonnet-4-5"]);

    expect(() =>
      host.resolveExecutable({
        agentProvider: "antigravity-cli",
        executablePath: "agy & calc.exe",
        prompt: "test",
      }),
    ).toThrow(/Invalid CLI executable path/);

    expect(() =>
      host.resolveExecutable({
        agentProvider: "custom-cli",
        executablePath: "   ",
        prompt: "test",
      }),
    ).toThrow(/No CLI executable path configured/);
  });

  it("normalizes Antigravity, Claude, Codex, Gemini, OpenCode, and plain-text stdout streams", () => {
    expect(
      extractCliStreamEvent(
        JSON.stringify({ event: { delta: { type: "text_delta", text: "Hello " } } }),
      ),
    ).toEqual({ delta: "Hello " });

    expect(
      extractCliStreamEvent(
        JSON.stringify({ type: "message", role: "assistant", content: "Gemini token" }),
      ),
    ).toEqual({ delta: "Gemini token" });

    expect(
      extractCliStreamEvent(
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Codex done" } }),
      ),
    ).toEqual({ finalResult: "Codex done" });

    expect(
      extractCliStreamEvent(
        JSON.stringify({ type: "text", part: { type: "text", text: "OpenCode chunk" } }),
      ),
    ).toEqual({ delta: "OpenCode chunk" });

    expect(extractCliStreamEvent("plain custom cli line")).toEqual({
      delta: "plain custom cli line\n",
    });
  });

  it("spawns CLI subprocess over stdin, streams JSONL deltas, redacts secrets on error, and integrates with streamProviderTurn", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-cli-bot-"));
    const scriptPath = path.join(tmpDir, "mock-agy.js");
    const wrapperPath =
      process.platform === "win32"
        ? path.join(tmpDir, "mock-agy.cmd")
        : path.join(tmpDir, "mock-agy.sh");

    fs.writeFileSync(
      scriptPath,
      [
        "let buf = '';",
        "process.stdin.on('data', (c) => { buf += c.toString(); });",
        "process.stdin.on('end', () => {",
        "  if (buf.includes('TRIGGER_FAIL')) {",
        "    process.stderr.write('Auth error with key ' + (process.env.GEMINI_API_KEY || ''));",
        "    process.exit(1);",
        "  }",
        "  process.stdout.write(JSON.stringify({ type: 'message', role: 'assistant', content: 'Antigravity reply: ' }) + '\\n');",
        "  process.stdout.write(JSON.stringify({ type: 'result', result: 'fallback' }) + '\\n');",
        "  process.stdout.write(JSON.stringify({ event: { delta: { type: 'text_delta', text: buf.trim() } } }) + '\\n');",
        "});",
      ].join("\n"),
      "utf8",
    );

    if (process.platform === "win32") {
      fs.writeFileSync(
        wrapperPath,
        `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
        "utf8",
      );
    } else {
      fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, {
        mode: 0o755,
      });
    }

    try {
      const host = new ClaudeAcpHost();
      const deltas: string[] = [];
      const output = await host.runPrompt({
        agentProvider: "antigravity-cli",
        executablePath: wrapperPath,
        model: "gemini-2.5-pro",
        effort: "high",
        prompt: "Check live DOM",
        streamEvents: true,
        onDelta: (d) => deltas.push(d),
      });

      expect(output).toBe("Antigravity reply: Check live DOM");
      expect(deltas).toEqual(["Antigravity reply: ", "Check live DOM"]);

      // Secret redaction on CLI subprocess error
      await expect(
        host.runPrompt({
          agentProvider: "antigravity-cli",
          executablePath: wrapperPath,
          apiKey: "super-secret-agy-token-123",
          prompt: "TRIGGER_FAIL",
          streamEvents: true,
        }),
      ).rejects.not.toThrow(/super-secret-agy-token-123/);

      // Integration with streamProviderTurn
      const spec = resolveModelSpec({ provider: "antigravity-cli", model: "gemini-2.5-pro" });
      const turn = await collectStreamedTurn(
        streamProviderTurn({
          ai: {
            provider: "antigravity-cli",
            model: "gemini-2.5-pro",
            apiKey: "",
            cliExecutablePath: wrapperPath,
            effort: "medium",
            includeActiveTabScreenshot: false,
            rateLimiterEnabled: true,
          },
          spec,
          systemText: "System",
          turns: [{ role: "user", text: "Stream check" }],
          tools: [],
        }),
      );
      expect(turn.provider).toBe("antigravity-cli");
      expect(turn.text).toContain("Antigravity reply:");
      expect(turn.text).toContain("Stream check");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
