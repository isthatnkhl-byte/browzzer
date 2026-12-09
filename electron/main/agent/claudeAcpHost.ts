import { spawn } from "node:child_process";
import type { AiEffortLevel, CliAgentProviderKind } from "../../../shared/types";
import type { AgentToolDefinition, ModelStreamEvent } from "../ports";
import { toModelRequestError } from "./failureTaxonomy";
import { AGENT_TOOL_DEFINITIONS } from "./toolExecutor";

const CLI_STREAM_SILENCE_MS = 10 * 60_000;

export interface ClaudeAcpMcpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface ClaudeAcpRunOptions {
  agentProvider?: CliAgentProviderKind | string;
  executablePath?: string;
  model?: string;
  effort?: AiEffortLevel;
  prompt: string;
  apiKey?: string;
  signal?: AbortSignal;
  tools?: AgentToolDefinition[];
  mcpServer?: ClaudeAcpMcpServerConfig;
  mcpConfigPath?: string;
  streamEvents?: boolean;
  silenceTimeoutMs?: number;
  onDelta?: (textDelta: string) => void;
}

export interface CliAgentPreset {
  readonly id: CliAgentProviderKind;
  readonly label: string;
  readonly defaultExecutable: string;
  readonly defaultModel: string;
  readonly apiKeyEnvVar?: string;
  buildArgs(opts: ClaudeAcpRunOptions): string[];
}

const VALID_CLI_EFFORT: Record<string, string | undefined> = {
  off: undefined,
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/**
 * Parameterized registry of supported local CLI agent bots,
 * invoked non-interactively with prompts piped over stdin.
 */
export const CLI_AGENT_PRESETS: Record<CliAgentProviderKind, CliAgentPreset> = {
  "antigravity-cli": {
    id: "antigravity-cli",
    label: "Antigravity CLI (agy)",
    defaultExecutable: "agy",
    defaultModel: "gemini-2.5-pro",
    apiKeyEnvVar: "GEMINI_API_KEY",
    buildArgs(opts) {
      const args = ["-p"];
      args.push("--output-format", opts.streamEvents ? "stream-json" : "text");
      if (opts.model?.trim()) {
        args.push("--model", opts.model.trim());
      }
      const mappedEffort = opts.effort ? VALID_CLI_EFFORT[opts.effort] : undefined;
      if (mappedEffort) {
        args.push("--effort", mappedEffort);
      }
      if (opts.mcpConfigPath?.trim()) {
        args.push("--settings", opts.mcpConfigPath.trim());
      }
      return args;
    },
  },
  "claude-acp": {
    id: "claude-acp",
    label: "Claude Code CLI (claude)",
    defaultExecutable: "claude",
    defaultModel: "claude-sonnet-4-5",
    apiKeyEnvVar: "ANTHROPIC_API_KEY",
    buildArgs(opts) {
      const tools = opts.tools ?? AGENT_TOOL_DEFINITIONS;
      const args = ["-p"];
      if (opts.streamEvents) {
        args.push("--output-format", "stream-json", "--verbose");
      } else {
        args.push("--output-format", "text");
      }
      if (opts.model?.trim()) {
        args.push("--model", opts.model.trim());
      }
      if (opts.mcpConfigPath?.trim()) {
        args.push("--mcp-config", opts.mcpConfigPath.trim());
      } else if (opts.mcpServer) {
        args.push(
          "--mcp-config",
          JSON.stringify({
            mcpServers: {
              browzzer: opts.mcpServer,
            },
          }),
        );
      }
      if (tools.length > 0 && (opts.mcpServer || opts.mcpConfigPath)) {
        args.push(
          "--allowedTools",
          tools.map((t) => `mcp__browzzer__${t.name}`).join(","),
        );
      }
      return args;
    },
  },
  "codex-cli": {
    id: "codex-cli",
    label: "OpenAI Codex CLI (codex)",
    defaultExecutable: "codex",
    defaultModel: "gpt-5",
    apiKeyEnvVar: "OPENAI_API_KEY",
    buildArgs(opts) {
      const args = ["exec", "-s", "read-only", "-a", "never", "--skip-git-repo-check"];
      if (opts.streamEvents) {
        args.push("--json");
      }
      if (opts.model?.trim()) {
        args.push("-c", `model=${JSON.stringify(opts.model.trim())}`);
      }
      args.push("-");
      return args;
    },
  },
  "gemini-cli": {
    id: "gemini-cli",
    label: "Google Gemini CLI (gemini)",
    defaultExecutable: "gemini",
    defaultModel: "gemini-2.5-pro",
    apiKeyEnvVar: "GEMINI_API_KEY",
    buildArgs(opts) {
      const args = ["-p", ""];
      if (opts.streamEvents) {
        args.push("--output-format", "stream-json");
      }
      if (opts.model?.trim()) {
        args.push("--model", opts.model.trim());
      }
      return args;
    },
  },
  "opencode-cli": {
    id: "opencode-cli",
    label: "OpenCode CLI (opencode)",
    defaultExecutable: "opencode",
    defaultModel: "anthropic/claude-sonnet-4-5",
    buildArgs(opts) {
      const args = ["run", "--auto"];
      if (opts.streamEvents) {
        args.push("--format", "json");
      }
      if (opts.model?.trim()) {
        args.push("--model", opts.model.trim());
      }
      return args;
    },
  },
  "custom-cli": {
    id: "custom-cli",
    label: "Custom Local CLI Bot",
    defaultExecutable: "",
    defaultModel: "default",
    buildArgs(opts) {
      return opts.model?.trim() && opts.model.trim() !== "default"
        ? ["--model", opts.model.trim()]
        : [];
    },
  },
};

export function isCliAgentProvider(provider: string): provider is CliAgentProviderKind {
  return Object.prototype.hasOwnProperty.call(CLI_AGENT_PRESETS, provider);
}

export function resolveCliPreset(provider?: string): CliAgentPreset {
  if (provider && isCliAgentProvider(provider)) {
    return CLI_AGENT_PRESETS[provider];
  }
  return CLI_AGENT_PRESETS["claude-acp"];
}

/**
 * Formats Browzzer's browser control tool list as an MCP tool policy & system appendix
 * so local CLI subprocesses receive explicit MCP tool schemas cleanly without shell injection.
 */
export function formatBrowzzerMcpToolAppendix(
  tools: readonly AgentToolDefinition[] = AGENT_TOOL_DEFINITIONS,
  serverName = "browzzer",
): string {
  const names = tools.map((t) => `mcp__${serverName}__${t.name}`).join(", ");
  return [
    `<browzzer_mcp_tools server="${serverName}">`,
    `Allowed browser tools: ${names}`,
    JSON.stringify(
      tools.map((t) => ({
        name: `mcp__${serverName}__${t.name}`,
        description: t.description,
        input_schema: t.parameters,
      })),
    ),
    `</browzzer_mcp_tools>`,
  ].join("\n");
}

/**
 * Normalizes NDJSON/JSONL output lines across Antigravity (`agy`), Claude Code,
 * Codex CLI, Gemini CLI, and OpenCode CLI into incremental text deltas or final results.
 */
export function extractCliStreamEvent(line: string): {
  delta?: string;
  finalResult?: string;
} {
  const trimmed = line.trim();
  if (!trimmed) return {};
  try {
    const ev = JSON.parse(trimmed) as {
      type?: string;
      role?: string;
      content?: unknown;
      text?: unknown;
      delta?: unknown;
      result?: unknown;
      event?: { delta?: { type?: string; text?: string } };
      item?: { type?: string; text?: unknown; content?: Array<{ text?: string }> };
      part?: { type?: string; text?: unknown };
    };

    // 1) Antigravity CLI / Claude CLI Anthropic-style delta
    if (ev.event?.delta?.type === "text_delta" && typeof ev.event.delta.text === "string") {
      return { delta: ev.event.delta.text };
    }
    if (typeof ev.delta === "string" && ev.delta) {
      return { delta: ev.delta };
    }

    // 2) Gemini CLI / Antigravity `type: "message"`
    if (ev.type === "message" && ev.role === "assistant" && typeof ev.content === "string") {
      return { delta: ev.content };
    }

    // 3) Codex CLI `item.completed` / `item.updated`
    if (
      (ev.type === "item.completed" || ev.type === "item.updated") &&
      ev.item &&
      typeof ev.item.text === "string"
    ) {
      return { finalResult: ev.item.text };
    }

    // 4) OpenCode CLI `type: "text"`
    if (ev.type === "text" && ev.part && typeof ev.part.text === "string") {
      return { delta: ev.part.text };
    }
    if (typeof ev.text === "string" && ev.text && ev.type !== "user") {
      return { delta: ev.text };
    }

    // 5) Final result envelope
    if (ev.type === "result" && typeof ev.result === "string") {
      return { finalResult: ev.result };
    }

    return {};
  } catch {
    // Plain-text streaming line (e.g. custom CLI bots without JSONL mode)
    return { delta: `${line}\n` };
  }
}

/**
 * Local CLI Agent Host (Antigravity, Claude Code, Codex, Gemini CLI, OpenCode, Custom CLI):
 * Pipes prompts safely over stdin instead of CLI args so untrusted web content can never
 * trigger Windows cmd.exe metacharacter injection, and normalizes all CLI output streams.
 */
export class ClaudeAcpHost {
  buildCliArgs(opts: ClaudeAcpRunOptions): string[] {
    return resolveCliPreset(opts.agentProvider).buildArgs(opts);
  }

  resolveExecutable(opts: ClaudeAcpRunOptions): string {
    const preset = resolveCliPreset(opts.agentProvider);
    const exe = (opts.executablePath || "").trim() || preset.defaultExecutable;
    if (!exe) {
      throw new Error(
        `No CLI executable path configured for "${preset.label}". Set it in Settings.`,
      );
    }
    if (/[&|<>^;\r\n\0]/.test(exe)) {
      throw new Error(
        preset.id === "claude-acp"
          ? "Invalid Claude CLI executable path."
          : `Invalid CLI executable path for ${preset.label}.`,
      );
    }
    return exe;
  }

  async runPrompt(opts: ClaudeAcpRunOptions): Promise<string> {
    const preset = resolveCliPreset(opts.agentProvider);
    const exe = this.resolveExecutable(opts);
    const args = this.buildCliArgs(opts);
    const fullPrompt =
      opts.mcpServer || opts.mcpConfigPath
        ? `${formatBrowzzerMcpToolAppendix(opts.tools)}\n\n${opts.prompt}`
        : opts.prompt;

    return new Promise((resolve, reject) => {
      const env: NodeJS.ProcessEnv = { ...process.env };
      if (opts.apiKey?.trim() && preset.apiKeyEnvVar) {
        env[preset.apiKeyEnvVar] = opts.apiKey.trim();
      }
      const child = spawn(exe, args, {
        env,
        shell: process.platform === "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdout = "";
      let lineBuf = "";
      let streamedText = "";
      let stderr = "";
      let silenceTimedOut = false;
      let silenceTimer: ReturnType<typeof setTimeout> | undefined;
      const timeoutMs = opts.silenceTimeoutMs ?? CLI_STREAM_SILENCE_MS;
      const secrets = opts.apiKey ? [opts.apiKey] : [];

      const clearSilence = () => {
        if (silenceTimer) {
          clearTimeout(silenceTimer);
          silenceTimer = undefined;
        }
      };

      const armSilence = () => {
        clearSilence();
        silenceTimer = setTimeout(() => {
          silenceTimedOut = true;
          try {
            child.kill();
          } catch {
            // Ignore kill error on already exited child
          }
        }, timeoutMs);
        silenceTimer.unref?.();
      };

      armSilence();

      child.stdout.on("data", (d) => {
        armSilence();
        const chunk = d.toString();
        stdout += chunk;
        if (!opts.streamEvents) return;
        lineBuf += chunk;
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const parsed = extractCliStreamEvent(line);
          if (parsed.delta) {
            streamedText += parsed.delta;
            opts.onDelta?.(parsed.delta);
          } else if (parsed.finalResult && !streamedText) {
            streamedText = parsed.finalResult;
            opts.onDelta?.(parsed.finalResult);
          }
        }
      });

      child.stderr.on("data", (d) => {
        armSilence();
        stderr += d.toString();
      });

      const onAbort = () => {
        clearSilence();
        child.kill();
        reject(new DOMException(`${preset.label} run aborted`, "AbortError"));
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      child.on("error", (err) => {
        clearSilence();
        opts.signal?.removeEventListener("abort", onAbort);
        reject(
          toModelRequestError(
            `Could not launch ${preset.label} (${exe}): ${err.message}. Verify executable path in Settings.`,
            false,
            secrets,
          ),
        );
      });

      child.on("close", (code) => {
        clearSilence();
        opts.signal?.removeEventListener("abort", onAbort);
        if (lineBuf.trim() && opts.streamEvents) {
          const tail = extractCliStreamEvent(lineBuf);
          if (tail.delta) {
            streamedText += tail.delta;
            opts.onDelta?.(tail.delta);
          } else if (tail.finalResult && !streamedText) {
            streamedText = tail.finalResult;
            opts.onDelta?.(tail.finalResult);
          }
        }
        if (silenceTimedOut) {
          reject(
            toModelRequestError(
              `${preset.label} stopped responding for ${timeoutMs / 1000} seconds, so the request timed out. [request phase: stream]`,
              false,
              secrets,
            ),
          );
          return;
        }
        if (code === 0) {
          const finalText = (streamedText || stdout).trim();
          resolve(finalText || `(Empty ${preset.label} response)`);
        } else {
          reject(
            toModelRequestError(
              stderr.trim() || `${preset.label} exited with code ${code}`,
              false,
              secrets,
            ),
          );
        }
      });

      try {
        child.stdin.end(fullPrompt);
      } catch {
        // Ignore broken pipe; child close handler will report error
      }
    });
  }

  async *streamPrompt(opts: ClaudeAcpRunOptions): AsyncGenerator<ModelStreamEvent> {
    const preset = resolveCliPreset(opts.agentProvider);
    const modelName = opts.model?.trim() || preset.defaultModel;
    yield {
      type: "start",
      provider: preset.id,
      model: modelName,
    };
    const buffered: string[] = [];
    const text = await this.runPrompt({
      ...opts,
      streamEvents: opts.streamEvents ?? true,
      onDelta: (delta) => {
        buffered.push(delta);
        opts.onDelta?.(delta);
      },
    });
    if (buffered.length > 0) {
      for (const delta of buffered) {
        yield { type: "text_delta", textDelta: delta };
      }
    } else if (text) {
      yield { type: "text_delta", textDelta: text };
    }
    yield {
      type: "done",
      stopReason: "end_turn",
      provider: preset.id,
      model: modelName,
    };
  }
}
