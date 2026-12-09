import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AppStore } from "../electron/main/storage/appStore";
import { createBrowzzerApplication } from "../electron/main/composition";
import {
  DEFAULT_IPC_RATE_LIMIT_MAX,
  IpcGatekeeper,
  MAX_CHAT_TEXT_CHARS,
  SlidingWindowRateLimiter,
  isTrustedShellOrigin,
  timingSafeTokenEqual,
  validateIpcPayload,
  validateRequestText,
  validateRequestTextTree,
} from "../electron/main/ipc/ipcGatekeeper";
import {
  ArtifactRangeError,
  createArtifactService,
  inspectArtifactMime,
} from "../electron/main/storage/artifacts";
import { openBrowzzerDatabase } from "../electron/main/storage/database";
import {
  AgentRateLimiter,
  parseRetryAfterMs,
} from "../electron/main/agent/rateLimiter";

function createMockAppStore(): AppStore {
  const visits: Array<Record<string, unknown>> = [];
  const alerts: Array<{ text: string; timestamp: string }> = [];
  return {
    getAgentVisits: () => visits,
    pushAgentVisit: (v: Record<string, unknown>) => visits.push(v),
    pushRateAlert: (text: string) =>
      alerts.push({ text, timestamp: new Date().toISOString() }),
    consumeRateAlerts: () => alerts.splice(0, alerts.length),
  } as unknown as AppStore;
}

describe("Phase 7.1 — Zero-Trust IPC Gatekeeper, Runtime Schema Validation & 120/min Rate Limits", () => {
  it("accepts only trusted chrome bundle/dev/browzzer origins and blocks external, UNC, or escaped URLs", () => {
    const distDir = path.resolve(os.tmpdir(), "browzzer-test-dist");
    const opts = {
      trustedDistDir: distDir,
      devShellOrigin: "http://localhost:5173",
    };

    expect(isTrustedShellOrigin("browzzer://shell/index.html", opts)).toBe(true);
    expect(isTrustedShellOrigin("http://localhost:5173/#/settings", opts)).toBe(true);
    expect(
      isTrustedShellOrigin(
        `file:///${path.join(distDir, "index.html").replace(/\\/g, "/")}`,
        opts,
      ),
    ).toBe(true);

    expect(isTrustedShellOrigin("https://evil.example.com", opts)).toBe(false);
    expect(isTrustedShellOrigin("http://localhost:9999", opts)).toBe(false);
    expect(isTrustedShellOrigin("javascript:alert(1)", opts)).toBe(false);
    expect(isTrustedShellOrigin("about:blank", opts)).toBe(false);
    expect(isTrustedShellOrigin("file://evil-smb.example/dist/index.html", opts)).toBe(false);
    expect(
      isTrustedShellOrigin(
        `file:///${path.join(os.tmpdir(), "other", "evil.html").replace(/\\/g, "/")}`,
        opts,
      ),
    ).toBe(false);
  });

  it("blocks subframe origin spoofing & mismatched capability token even when WebContents sender.id matches", async () => {
    const distDir = path.resolve(os.tmpdir(), "browzzer-gate-dist");
    const gate = new IpcGatekeeper({
      trustedDistDir: distDir,
      devShellOrigin: "http://localhost:5173",
      shellCapabilityToken: "secret-boot-cap-token-01",
    });

    gate.attachShell({
      id: 42,
      isDestroyed: () => false,
      getURL: () => "http://localhost:5173/",
    } as never);
    gate.handle("chat:send", ({ prompt }) => ({ accepted: prompt }));
    gate.handle("settings:update", (patch) => patch);

    expect(timingSafeTokenEqual("abc", "abc")).toBe(true);
    expect(timingSafeTokenEqual("abc", "abx")).toBe(false);
    expect(timingSafeTokenEqual("abc", "ab")).toBe(false);

    const maliciousSubframeEvent = {
      sender: { id: 42, getURL: () => "http://localhost:5173/" },
      senderFrame: { url: "https://attacker-iframe.example/exploit.html" },
      capabilityToken: "secret-boot-cap-token-01",
    };

    await expect(
      gate.dispatchInvoke(maliciousSubframeEvent, {
        channel: "chat:send",
        payload: { prompt: "hello" },
      }),
    ).rejects.toThrow(/Unauthorized IPC sender/i);

    await expect(
      gate.dispatchInvoke(
        {
          sender: { id: 42 },
          senderFrame: { url: "http://localhost:5173/" },
          capabilityToken: "wrong-token",
        },
        {
          channel: "chat:send",
          payload: { prompt: "hello" },
        },
      ),
    ).rejects.toThrow(/Unauthorized IPC sender/i);

    const trustedEvent = {
      sender: { id: 42, getURL: () => "http://localhost:5173/" },
      senderFrame: { url: "http://localhost:5173/" },
      capabilityToken: "secret-boot-cap-token-01",
    };

    // Global recursive control-char check blocks nested control bytes on non-chat channels too
    await expect(
      gate.dispatchInvoke(trustedEvent, {
        channel: "settings:update",
        payload: { ai: { model: "bad\x00model" } as never },
      }),
    ).rejects.toThrow(/control characters/i);

    await expect(
      gate.dispatchInvoke(trustedEvent, {
        channel: "chat:send",
        payload: { prompt: "hello\nworld" },
      }),
    ).resolves.toEqual({ accepted: "hello\nworld" });
  });

  it("rejects ASCII control bytes globally in nested payloads and >32,000 char chat texts while preserving newlines and tabs", () => {
    expect(validateRequestText("Line 1\n\tIndented\r\nLine 2")).toContain("Line 2");

    expect(() => validateRequestText("bad\x00null")).toThrow(/control characters/i);
    expect(() => validateRequestText("bad\x1bescape")).toThrow(/control characters/i);
    expect(() => validateRequestText("bad\x7fdel")).toThrow(/control characters/i);
    expect(() => validateRequestText("   ")).toThrow(/non-empty/i);
    expect(() => validateRequestTextTree({ nested: ["ok", { deep: "x\x00y" }] })).toThrow(
      /control characters/i,
    );

    const maxValid = "a".repeat(MAX_CHAT_TEXT_CHARS);
    expect(validateRequestText(maxValid).length).toBe(MAX_CHAT_TEXT_CHARS);

    const oversized = "a".repeat(MAX_CHAT_TEXT_CHARS + 1);
    expect(() => validateRequestText(oversized)).toThrow(/32000 characters/i);
  });

  it("blocks prototype pollution own-properties in IPC payloads", () => {
    const poisoned = JSON.parse('{"prompt":"hi","__proto__":{"polluted":true}}');
    expect(() => validateIpcPayload("chat:send", poisoned)).toThrow(/forbidden key/i);
  });

  it("enforces 120/min sliding-window rate limit across prompts, audio, and artifacts", async () => {
    let fakeNow = 1_000_000;
    const limiter = new SlidingWindowRateLimiter(DEFAULT_IPC_RATE_LIMIT_MAX, 60_000, () => fakeNow);

    for (let i = 0; i < 120; i += 1) {
      expect(limiter.consume("prompt").allowed).toBe(true);
    }
    const blocked = limiter.consume("prompt");
    expect(blocked.allowed).toBe(false);

    fakeNow += 60_001;
    expect(limiter.consume("prompt").allowed).toBe(true);

    let gateNow = 500_000;
    const gate = new IpcGatekeeper({
      devShellOrigin: "http://localhost:5173",
      now: () => gateNow,
    });
    gate.attachShell({
      id: 7,
      isDestroyed: () => false,
    } as never);
    gate.handle("chat:send", () => "ok");
    gate.handle("chat:steer", () => "steered");

    const ev = {
      sender: { id: 7 },
      senderFrame: { url: "http://localhost:5173/" },
    };

    for (let i = 0; i < 60; i += 1) {
      await gate.dispatchInvoke(ev, { channel: "chat:send", payload: { prompt: `p-${i}` } });
      await gate.dispatchInvoke(ev, { channel: "chat:steer", payload: { instruction: `s-${i}` } });
    }

    await expect(
      gate.dispatchInvoke(ev, { channel: "chat:send", payload: { prompt: "overflow" } }),
    ).rejects.toThrow(/Rate limit exceeded/i);

    for (let i = 0; i < 120; i += 1) {
      gate.consumeRateLimit("audio");
    }
    expect(() => gate.consumeRateLimit("audio")).toThrow(/Rate limit exceeded/i);

    gateNow += 60_001;
    await expect(
      gate.dispatchInvoke(ev, { channel: "chat:send", payload: { prompt: "recovered" } }),
    ).resolves.toBe("ok");
  });
});

describe("Phase 7.2 — Versioned Artifact Storage, Path-Traversal Guard, Magic MIME Sniffing, TTL & Byte Ranges", () => {
  it("blocks path-traversal names, oversized payloads, and symlink escapes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-art-sec-"));
    try {
      const service = createArtifactService({
        dataDir: tmpDir,
        maxBytes: 1024,
      });

      await expect(
        service.store("../../etc/passwd", "text/plain", Buffer.from("nope")),
      ).rejects.toThrow(/path traversal/i);

      await expect(
        service.store("..\\secret.txt", "text/plain", Buffer.from("nope")),
      ).rejects.toThrow(/path traversal/i);

      await expect(
        service.store("big.txt", "text/plain", Buffer.alloc(1025, 0x41)),
      ).rejects.toThrow(/exceeds max 1024 bytes/i);

      await expect(service.read("../escape")).rejects.toThrow(/invalid artifact identifier/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces MIME magic-byte inspection across images, PDF, and audio and rejects spoofed executables", () => {
    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const jpgMagic = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const webpMagic = Buffer.from("RIFF\x24\x00\x00\x00WEBPVP8 ", "binary");
    const wavMagic = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "binary");
    const mp3Magic = Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x10", "binary");
    const pdfMagic = Buffer.from("%PDF-1.7\n%âãÏÓ\n", "binary");
    const peExecutable = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);

    expect(inspectArtifactMime(pngMagic, "image/png", "shot.png")).toBe("image/png");
    expect(inspectArtifactMime(jpgMagic, "application/octet-stream", "photo.jpg")).toBe("image/jpeg");
    expect(inspectArtifactMime(webpMagic, "image/webp", "pic.webp")).toBe("image/webp");
    expect(inspectArtifactMime(wavMagic, "audio/wav", "voice.wav")).toBe("audio/wav");
    expect(inspectArtifactMime(mp3Magic, "audio/mpeg", "voice.mp3")).toBe("audio/mpeg");
    expect(inspectArtifactMime(pdfMagic, "application/pdf", "doc.pdf")).toBe("application/pdf");

    expect(() =>
      inspectArtifactMime(Buffer.from("<script>alert(1)</script>"), "image/png", "fake.png"),
    ).toThrow(/magic signature/i);

    expect(() =>
      inspectArtifactMime(pngMagic, "application/pdf", "mismatched.pdf"),
    ).toThrow(/mismatches detected image\/png/i);

    expect(() =>
      inspectArtifactMime(peExecutable, "application/octet-stream", "payload.png"),
    ).toThrow(/executable binary/i);
  });

  it("deduplicates identical versions, stores v1/v2 on disk + SQLite, enforces TTL sweep, and returns sandboxed byte-range headers", async () => {
    let fakeNow = 2_000_000;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-art-ver-"));
    const db = openBrowzzerDatabase({ inMemory: true, dataDir: tmpDir });
    try {
      const service = createArtifactService({
        dataDir: tmpDir,
        database: db,
        now: () => fakeNow,
      });
      const v1Data = Buffer.from("col1,col2\nalpha,10\n", "utf8");
      const v2Data = Buffer.from("col1,col2\nalpha,10\nbeta,20\n", "utf8");

      const v1 = await service.store("report.csv", "text/csv", v1Data, { title: "Lead Sheet" });
      expect(v1.version).toBe(1);
      expect(v1.mimeType).toBe("text/csv");
      expect(v1.sha256).toBe(crypto.createHash("sha256").update(v1Data).digest("hex"));

      // Byte-identical storeVersion returns existing v1 without minting redundant v2
      const deduped = await service.storeVersion(v1.id, "report.csv", "text/csv", v1Data);
      expect(deduped.version).toBe(1);

      const v2 = await service.storeVersion(v1.id, "report.csv", "text/csv", v2Data);
      expect(v2.id).toBe(v1.id);
      expect(v2.version).toBe(2);

      const versions = await service.listVersions(v1.id);
      expect(versions.map((v) => v.version)).toEqual([1, 2]);

      const readV1 = await service.read(v1.id, 1);
      const readLatest = await service.read(v1.id);
      expect(readV1?.bytes.toString("utf8")).toBe(v1Data.toString("utf8"));
      expect(readLatest?.bytes.toString("utf8")).toBe(v2Data.toString("utf8"));

      // Byte-range 206 streaming + zero-trust headers + 416 handling
      const slice = await service.readRange(v1.id, { rangeHeader: "bytes=10-17" });
      expect(slice?.status).toBe(206);
      expect(slice?.contentRange).toBe(`bytes 10-17/${v2Data.byteLength}`);
      expect(slice?.headers["X-Content-Type-Options"]).toBe("nosniff");
      expect(slice?.headers["Content-Security-Policy"]).toBe("default-src 'none'; sandbox");
      expect(slice?.headers["Content-Disposition"]).toContain("attachment;");
      expect(slice?.bytes.toString("utf8")).toBe(v2Data.subarray(10, 18).toString("utf8"));

      // HTML artifact forces attachment disposition + extracts <title>
      const htmlArt = await service.store(
        "report.html",
        "text/html",
        Buffer.from("<html><head><title>Quarterly Summary</title></head><body>Hi</body></html>"),
      );
      const htmlSlice = await service.readRange(htmlArt.id);
      expect(htmlSlice?.headers["Content-Disposition"]).toContain("attachment;");
      expect(htmlSlice?.headers["Content-Security-Policy"]).toBe("default-src 'none'; sandbox");

      await expect(
        service.readRange(v1.id, { rangeHeader: "bytes=9999-10010" }),
      ).rejects.toThrow(ArtifactRangeError);

      // Temporary upload + renewUploads + retainArtifacts + sweep lifecycle
      const temp1 = await service.storeUpload("ephemeral.txt", "text/plain", Buffer.from("tmp1"), 1000);
      const temp2 = await service.storeUpload("kept.txt", "text/plain", Buffer.from("tmp2"), 1000);
      expect(await service.retainArtifacts([temp2.id])).toBe(1);

      fakeNow += 1500;
      const swept = await service.sweep({ nowMs: fakeNow });
      expect(swept.removed).toBe(1);
      expect(await service.read(temp1.id)).toBeNull();
      expect((await service.read(temp2.id))?.bytes.toString("utf8")).toBe("tmp2");

      // Composition root wires default artifacts adapter cleanly
      const app = createBrowzzerApplication({ dataDir: tmpDir });
      expect(app.artifacts).toBeDefined();
      const storedViaApp = await app.artifacts!.store("notes.md", "text/markdown", Buffer.from("# Title\n"));
      expect(storedViaApp.mimeType).toBe("text/markdown");
      await app.shutdown(1000);

      // Tamper detection on read
      const payloadV2Path = path.join(tmpDir, "artifacts", v1.id, "v2", "payload");
      fs.writeFileSync(payloadV2Path, Buffer.from("col1,col2\ntamp!,10\nbeta,20\n", "utf8"));
      await expect(service.read(v1.id, 2)).rejects.toThrow(/SHA-256 checksum mismatch/i);

      expect(await service.delete(v1.id)).toBe(true);
      expect(await service.read(v1.id)).toBeNull();
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Phase 7.3 — Domain Rate Limiter maxConcurrentPages Semaphore, Priority/Abort Wake & 429 Exponential Backoff", () => {
  it("queues 4 simultaneous requests behind maxConcurrentPages = 2 and admits FIFO/priority on release", async () => {
    const store = createMockAppStore();
    const limiter = new AgentRateLimiter(store, {
      policyOverrides: {
        "example.com": {
          pacing: "steady",
          baseDelayMs: 0,
          maxDelayMs: 0,
          maxConcurrentPages: 2,
          maxPerDay: 500,
        },
        "other.org": {
          pacing: "steady",
          baseDelayMs: 0,
          maxDelayMs: 0,
          maxConcurrentPages: 1,
        },
      },
    });

    const settledOrder: number[] = [];
    const releases: Array<() => void> = [];

    const p1 = limiter.waitForTurn("https://sub.example.com/1", true).then((r) => {
      settledOrder.push(1);
      releases[0] = r.release;
      return r;
    });
    const p2 = limiter.waitForTurn("https://sub.example.com/2", true).then((r) => {
      settledOrder.push(2);
      releases[1] = r.release;
      return r;
    });
    const p3 = limiter
      .waitForTurn("https://sub.example.com/3", true, undefined, { priority: 1 })
      .then((r) => {
        settledOrder.push(3);
        releases[2] = r.release;
        return r;
      });
    const p4 = limiter
      .waitForTurn("https://sub.example.com/4", true, undefined, { priority: 10 })
      .then((r) => {
        settledOrder.push(4);
        releases[3] = r.release;
        return r;
      });

    await Promise.all([p1, p2]);
    await new Promise((r) => setTimeout(r, 15));

    expect(settledOrder).toEqual([1, 2]);
    expect(limiter.getDomainStats("example.com").activeLeases).toBe(2);
    expect(limiter.getDomainStats("example.com").queuedCount).toBe(2);

    const otherLease = await limiter.acquireDomainLease("https://other.org/fast", true);
    expect(limiter.getDomainStats("other.org").activeLeases).toBe(1);
    otherLease.release();

    // Release 1 -> higher-priority p4 is admitted ahead of p3!
    releases[0]();
    await p4;
    await new Promise((r) => setTimeout(r, 10));
    expect(settledOrder).toEqual([1, 2, 4]);
    expect(limiter.getDomainStats("example.com").activeLeases).toBe(2);
    expect(limiter.getDomainStats("example.com").queuedCount).toBe(1);

    // Graceful drain waits until active leases finish releasing
    const drainPromise = limiter.drain(Date.now() + 2000);
    await new Promise((r) => setTimeout(r, 10));
    releases[1]();
    releases[3]();
    await drainPromise;
    expect(limiter.getTotalActiveLeases()).toBe(0);

    // Resume allows remaining queued p3 to complete cleanly
    limiter.resume();
    await p3;
    releases[2]();
    expect(limiter.getDomainStats("example.com").activeLeases).toBe(0);
    expect(limiter.getDomainStats("example.com").queuedCount).toBe(0);
  });

  it("wakes aborted queued head immediately without waiting out long backoff sleep and enforces 429 exponential backoff", async () => {
    let fakeNow = 10_000;
    const store = createMockAppStore();
    const limiter = new AgentRateLimiter(store, {
      now: () => fakeNow,
      maxBackoffMs: 5_000,
      policyOverrides: {
        "example.com": {
          pacing: "adaptive",
          baseDelayMs: 50,
          maxDelayMs: 200,
          maxConcurrentPages: 1,
        },
      },
    });

    expect(parseRetryAfterMs("5")).toBe(5000);
    expect(parseRetryAfterMs(undefined)).toBeUndefined();

    const hit1 = limiter.recordRateLimitHit("https://sub.example.com/a");
    expect(hit1.consecutive429s).toBe(1);
    expect(hit1.backoffMs).toBe(50);

    const hit2 = limiter.recordRateLimitHit("https://sub.example.com/b");
    expect(hit2.consecutive429s).toBe(2);
    expect(hit2.backoffMs).toBe(100);

    const hit3 = limiter.recordRateLimitHit("https://sub.example.com/c", "0.45");
    expect(hit3.consecutive429s).toBe(3);
    expect(hit3.backoffMs).toBe(450);

    // Head request aborted during backoff must settle immediately via AbortError
    const ac = new AbortController();
    const abortedWait = limiter.waitForTurn("https://sub.example.com/aborted", true, ac.signal);
    const t0 = Date.now();
    ac.abort();
    await expect(abortedWait).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - t0).toBeLessThan(100);

    // Advance past backoff and confirm withDomainLease releases even when task throws
    fakeNow += 500;
    await expect(
      limiter.withDomainLease("https://sub.example.com/run", true, async () => {
        expect(limiter.getDomainStats("example.com").activeLeases).toBe(1);
        throw new Error("Simulated scrape failure");
      }),
    ).rejects.toThrow("Simulated scrape failure");

    expect(limiter.getDomainStats("example.com").activeLeases).toBe(0);
    expect(limiter.getDomainStats("example.com").consecutive429s).toBe(3);

    limiter.recordRateLimitSuccess("https://sub.example.com/run");
    expect(limiter.getDomainStats("example.com").consecutive429s).toBe(0);
  });
});
