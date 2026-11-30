import { spawn } from "node:child_process";

/**
 * Local `ClaudeAgentHost` (ACP subprocess launcher):
 * Runs local `claude -p --output-format stream-json` or custom ACP adapter
 * without blocking Electron's main thread.
 */
export class ClaudeAcpHost {
  async runPrompt(opts: {
    executablePath?: string;
    prompt: string;
    apiKey?: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const exe = opts.executablePath?.trim() || "claude";
    return new Promise((resolve, reject) => {
      const env = {
        ...process.env,
        ...(opts.apiKey ? { ANTHROPIC_API_KEY: opts.apiKey } : {}),
      };
      const child = spawn(exe, ["-p", opts.prompt, "--output-format", "text"], {
        env,
        shell: process.platform === "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        stdout += d.toString();
      });
      child.stderr.on("data", (d) => {
        stderr += d.toString();
      });

      const onAbort = () => {
        child.kill();
        reject(new DOMException("Claude Agent run aborted", "AbortError"));
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      child.on("error", (err) => {
        opts.signal?.removeEventListener("abort", onAbort);
        reject(
          new Error(
            `Could not launch Claude CLI (${exe}): ${err.message}. Verify executable path in Settings.`,
          ),
        );
      });

      child.on("close", (code) => {
        opts.signal?.removeEventListener("abort", onAbort);
        if (code === 0) {
          resolve(stdout.trim() || "(Empty Claude CLI response)");
        } else {
          reject(new Error(stderr.trim() || `Claude CLI exited with code ${code}`));
        }
      });
    });
  }
}
