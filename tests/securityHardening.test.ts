import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { assertTrustedUpdaterUrl } from "../electron/main/browser/appUpdater";
import {
  classifyProtocolNavigation,
  normalizeNavigationInput,
} from "../electron/main/browser/urlUtils";
import { ClaudeAcpHost } from "../electron/main/agent/claudeAcpHost";

describe("Public distribution security hardening", () => {
  it("blocks script/control-char schemes in navigation input and protocol transitions", () => {
    expect(normalizeNavigationInput("javascript:alert(1)")).toBe("about:blank");
    expect(normalizeNavigationInput("vbscript:msgbox(1)")).toBe("about:blank");
    expect(classifyProtocolNavigation("javascript:alert(1)", "https://example.com")).toBe("block");
    expect(classifyProtocolNavigation("file:///C:/Windows/win.ini", "https://example.com")).toBe("block");
    expect(classifyProtocolNavigation("devtools://devtools/bundled/inspector.html", "https://example.com")).toBe("block");
    expect(classifyProtocolNavigation("ms-settings:windowsupdate", "https://example.com")).toBe("block");
    expect(classifyProtocolNavigation("vscode://vscode.git/clone?url=https://evil.com", "https://example.com")).toBe("block");
    expect(classifyProtocolNavigation("mailto:hello@example.com", "https://example.com")).toBe("external");
    expect(classifyProtocolNavigation("https://example.com/path", "https://example.com")).toBe("allow");
  });

  it("enforces HTTPS and trusted GitHub CDN hostnames in AppUpdater", () => {
    expect(assertTrustedUpdaterUrl("https://api.github.com/repos/isthatnkhl-byte/vizzard-browser/releases/latest").hostname).toBe("api.github.com");
    expect(assertTrustedUpdaterUrl("https://objects.githubusercontent.com/github-production-release-asset/123").hostname).toBe("objects.githubusercontent.com");
    expect(() => assertTrustedUpdaterUrl("http://github.com/isthatnkhl-byte/vizzard-browser/releases/latest")).toThrow(/insecure/i);
    expect(() => assertTrustedUpdaterUrl("https://evil.example.com/VizzardSetup.exe")).toThrow(/untrusted/i);
  });

  it("rejects command metacharacters in Claude CLI executable path", async () => {
    const host = new ClaudeAcpHost();
    await expect(
      host.runPrompt({
        executablePath: "claude & calc.exe",
        prompt: "hello",
      }),
    ).rejects.toThrow(/Invalid Claude CLI executable path/i);
  });

  it("encrypts API keys and Spotify tokens at rest when OS safeStorage is available and restores cleanly", async () => {
    const mockSafeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (plain: string) => Buffer.from(`sealed:${plain}`, "utf8"),
      decryptString: (buf: Buffer) => {
        const text = buf.toString("utf8");
        if (!text.startsWith("sealed:")) throw new Error("Bad ciphertext");
        return text.slice("sealed:".length);
      },
    };

    const { AppStore } = await import("../electron/main/storage/appStore");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-sec-"));
    try {
      const store = new AppStore(tmpDir, { safeStorage: mockSafeStorage });
      store.updateSettings({
        ai: {
          provider: "openai",
          model: "gpt-4o-mini",
          fastModel: "gpt-4o-mini",
          apiKey: "sk-test-secret-key-12345",
          baseUrl: "",
          claudeExecutablePath: "",
          includeActiveTabScreenshot: true,
          rateLimiterEnabled: true,
        },
      });
      store.setSpotifyTokens({
        accessToken: "sp-access-999",
        refreshToken: "sp-refresh-888",
        expiresAt: Date.now() + 60_000,
        clientId: "spotify-client-id-public",
      });
      store.flushSync();

      const diskText = fs.readFileSync(path.join(tmpDir, "vizzard.db"), "utf8");
      expect(diskText).toContain("enc:dpapi:");
      expect(diskText).not.toContain("sk-test-secret-key-12345");
      expect(diskText).not.toContain("sp-access-999");
      expect(diskText).not.toContain("sp-refresh-888");

      const reloaded = new AppStore(tmpDir, { safeStorage: mockSafeStorage });
      expect(reloaded.getSettings().ai.apiKey).toBe("sk-test-secret-key-12345");
      expect(reloaded.getSpotifyTokens()?.accessToken).toBe("sp-access-999");
      expect(reloaded.getSpotifyTokens()?.refreshToken).toBe("sp-refresh-888");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
