import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { BrowserSettings } from "../../../shared/types";
import { streamWithFallback } from "../agent/fallback";
import { ModelCooldownTracker } from "../agent/failureTaxonomy";
import {
  lighterEffort,
  probeOllamaCapabilities,
  resolveModelSpec,
} from "../agent/modelCatalog";
import {
  streamProviderTurn,
  type ConversationTurn,
} from "../agent/models";
import { estimateConversationTokens } from "../agent/models";
import type {
  StudioAnnotationMark,
  StudioDocKind,
  StudioDocumentState,
} from "../ports";

export type { StudioAnnotationMark, StudioDocKind, StudioDocumentState };

export interface StudioDocumentPayload {
  source: string;
  fileName: string;
  ext: string;
  kind: StudioDocKind;
  sizeBytes: number;
  pdfBytes: Uint8Array;
  pdfBase64?: string;
}

export const ALL_STUDIO_EXTENSIONS = new Set([".pdf"]);
const AUTO_OPEN_REMOTE_EXTENSIONS = new Set([".pdf"]);
const MAX_DOCUMENT_BYTES = 150 * 1024 * 1024;

export function getExtensionFromTarget(target: string): string {
  const clean = (target || "").trim();
  if (!clean) return "";
  try {
    if (/^(https?|file):/i.test(clean)) {
      const parsed = new URL(clean);
      return path.extname(decodeURIComponent(parsed.pathname)).toLowerCase();
    }
  } catch {
    // Fallback to raw path parsing
  }
  return path.extname(clean.split(/[?#]/)[0]).toLowerCase();
}

export function isStudioSupportedDocument(
  target: string,
  opts?: { remoteOnlyRich?: boolean },
): boolean {
  const clean = (target || "").trim();
  if (!clean || clean.toLowerCase().startsWith("browzzer://")) return false;
  const ext = getExtensionFromTarget(clean);
  if (!ext) return false;
  if (opts?.remoteOnlyRich && /^https?:/i.test(clean)) {
    return AUTO_OPEN_REMOTE_EXTENSIONS.has(ext);
  }
  return ALL_STUDIO_EXTENSIONS.has(ext);
}

export function buildStudioUrl(target: string): string {
  return `browzzer://tools?file=${encodeURIComponent(target)}`;
}

export function extractStudioFileFromUrl(studioUrl: string): string | null {
  try {
    const qIndex = studioUrl.indexOf("?");
    if (qIndex === -1) return null;
    const params = new URLSearchParams(studioUrl.slice(qIndex + 1));
    const file = params.get("file");
    return file && file.trim() ? file.trim() : null;
  } catch {
    return null;
  }
}

export function detectStudioKind(_ext: string): StudioDocKind {
  return "pdf";
}

/**
 * Searches the first 4 KiB for `%PDF-` so PDFs with leading BOM/whitespace or server banners load cleanly.
 */
export function findPdfHeaderOffset(buf: Buffer): number {
  const limit = Math.min(buf.length, 4096);
  const sig = Buffer.from("%PDF-", "ascii");
  return buf.subarray(0, limit).indexOf(sig);
}

async function fetchPdfBufferWithSession(url: string): Promise<{ buf: Buffer; contentType: string }> {
  const headers: Record<string, string> = {
    Accept: "application/pdf,application/octet-stream;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
  };
  try {
    const anchor = typeof __filename === "string" ? __filename : path.join(process.cwd(), "package.json");
    const req = createRequire(anchor);
    const electronMod = req("electron") as {
      session?: { defaultSession?: { fetch?: typeof fetch } };
      net?: { fetch?: typeof fetch };
    };
    const fetcher = electronMod?.session?.defaultSession?.fetch ?? electronMod?.net?.fetch;
    if (typeof fetcher === "function") {
      const res = await fetcher(url, { redirect: "follow", headers, credentials: "include" } as RequestInit);
      if (res.ok) {
        const arr = await res.arrayBuffer();
        return {
          buf: Buffer.from(arr),
          contentType: (res.headers.get("content-type") || "").toLowerCase(),
        };
      }
    }
  } catch {
    // Standalone Node / test environment: fall through to global fetch
  }

  const res = await fetch(url, { redirect: "follow", headers });
  if (!res.ok) {
    throw new Error(`Failed to fetch PDF (HTTP ${res.status}).`);
  }
  const arr = await res.arrayBuffer();
  return {
    buf: Buffer.from(arr),
    contentType: (res.headers.get("content-type") || "").toLowerCase(),
  };
}

export async function loadStudioDocument(sourceInput: string): Promise<StudioDocumentPayload> {
  const rawSource = (sourceInput || "").trim();
  if (!rawSource) {
    throw new Error("No PDF path or URL provided.");
  }

  let buf: Buffer;
  let fileName: string;

  if (/^https?:\/\//i.test(rawSource)) {
    const fetched = await fetchPdfBufferWithSession(rawSource);
    if (fetched.buf.byteLength > MAX_DOCUMENT_BYTES) {
      throw new Error("PDF exceeds 150 MB Studio size limit.");
    }
    buf = fetched.buf;
    const parsedUrl = new URL(rawSource);
    const rawName = path.basename(decodeURIComponent(parsedUrl.pathname)) || "document.pdf";
    fileName = rawName.toLowerCase().endsWith(".pdf") ? rawName : `${rawName}.pdf`;

    const pdfOffset = findPdfHeaderOffset(buf);
    if (pdfOffset === -1) {
      const headSample = buf.subarray(0, 512).toString("utf8").trim().toLowerCase();
      if (fetched.contentType.includes("text/html") || headSample.startsWith("<!doctype") || headSample.startsWith("<html")) {
        throw new Error("This URL returned an HTML webpage instead of a PDF file (the site may require sign-in or download confirmation).");
      }
      throw new Error("Remote response does not contain a valid %PDF- file header.");
    }
    if (pdfOffset > 0) {
      buf = buf.subarray(pdfOffset);
    }
  } else {
    let localPath: string;
    if (/^file:\/\//i.test(rawSource)) {
      const u = new URL(rawSource);
      u.search = "";
      u.hash = "";
      localPath = fileURLToPath(u.href);
    } else {
      localPath = path.resolve(rawSource.split(/[?#]/)[0] || rawSource);
    }

    if (!fs.existsSync(localPath)) {
      throw new Error(`PDF file not found: ${localPath}`);
    }
    const stat = fs.statSync(localPath);
    if (!stat.isFile()) {
      throw new Error(`Target is not a file: ${localPath}`);
    }
    if (stat.size > MAX_DOCUMENT_BYTES) {
      throw new Error("PDF exceeds 150 MB Studio size limit.");
    }
    buf = fs.readFileSync(localPath);
    fileName = path.basename(localPath);

    const pdfOffset = findPdfHeaderOffset(buf);
    if (pdfOffset === -1) {
      throw new Error(`"${fileName}" does not contain a valid %PDF- header.`);
    }
    if (pdfOffset > 0) {
      buf = buf.subarray(pdfOffset);
    }
  }

  return {
    source: rawSource,
    fileName,
    ext: ".pdf",
    kind: "pdf",
    sizeBytes: buf.length,
    pdfBytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
  };
}

export class DocumentStudioStore {
  private readonly filePath: string;
  private records = new Map<string, StudioDocumentState>();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "doc-studio-state.json");
    this.load();
  }

  private normalizeKey(source: string): string {
    return (source || "").trim().toLowerCase();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as StudioDocumentState[];
      if (Array.isArray(raw)) {
        for (const item of raw) {
          if (item?.source && item.kind === "pdf") {
            this.records.set(this.normalizeKey(item.source), item);
          }
        }
      }
    } catch {
      // Start fresh on corrupt state
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const list = [...this.records.values()]
        .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
        .slice(0, 60);
      fs.writeFileSync(this.filePath, JSON.stringify(list, null, 2), "utf8");
    } catch {
      // Ignore write failures
    }
  }

  getState(source: string): StudioDocumentState | null {
    return this.records.get(this.normalizeKey(source)) ?? null;
  }

  saveState(state: StudioDocumentState): StudioDocumentState {
    const key = this.normalizeKey(state.source);
    const updated: StudioDocumentState = {
      ...state,
      kind: "pdf",
      lastOpenedAt: state.lastOpenedAt || Date.now(),
    };
    this.records.set(key, updated);
    this.save();
    return updated;
  }

  listRecent(limit = 16): StudioDocumentState[] {
    return [...this.records.values()]
      .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
      .slice(0, limit);
  }
}

export interface StudioPageImage {
  page: number;
  mimeType: "image/jpeg" | "image/png";
  base64: string;
}

const studioCooldowns = new ModelCooldownTracker();
const studioOllamaContextCache = new Map<string, number>();

export async function summarizeDocumentWithAi(
  ai: BrowserSettings["ai"],
  fileName: string,
  content: string,
  question?: string,
  pageImages?: StudioPageImage[],
  signal?: AbortSignal,
): Promise<string> {
  const clipped = content.slice(0, 32000);
  const imgs = Array.isArray(pageImages) ? pageImages.slice(0, 4) : [];
  const visualNote =
    imgs.length > 0
      ? `\n[Attached visual snapshots of PDF pages: ${imgs.map((i) => `Page ${i.page}`).join(", ")}. Read any diagrams, chemical structures, equations, figures, tables, or scanned text directly from these images.]`
      : "";
  const userPrompt = question?.trim()
    ? `PDF Document: "${fileName}"${visualNote}\n\nQuestion: ${question.trim()}\n\nExtracted Text:\n${clipped}`
    : `Summarize PDF "${fileName}" cleanly in structured Markdown:${visualNote}\n1. **TL;DR** (2-3 sentences)\n2. **Key Takeaways** (bullet points)\n3. **Action Items / Notable Details** (if any)\n\nExtracted Text:\n${clipped}`;

  const hasBackupCredential = Boolean(
    ai.backups?.some((b) => Boolean(b.apiKey?.trim()) || b.provider === "ollama"),
  );
  const localEndpointWithoutKey =
    ai.provider === "ollama" || (ai.provider === "compatible" && Boolean(ai.baseUrl?.trim()));
  if (!localEndpointWithoutKey && !ai.apiKey?.trim() && !hasBackupCredential) {
    throw new Error(
      `No API key configured for "${ai.provider}". Configure AI in browzzer://settings or use the instant Offline Summary.`,
    );
  }

  const primarySpec = resolveModelSpec(ai);
  const routedAi: BrowserSettings["ai"] = {
    ...ai,
    effort: lighterEffort(primarySpec.efforts, ai.effort ?? "medium", "background"),
  };
  const systemText =
    "You are Browzzer PDF Studio's concise technical summarizer. Extract key facts, structure answers in Markdown, and inspect any attached page snapshots accurately.";
  const turns: ConversationTurn[] = [
    {
      role: "user",
      text: userPrompt,
      ...(imgs.length > 0
        ? { images: imgs.map((img) => ({ mimeType: img.mimeType, data: img.base64 })) }
        : {}),
    },
  ];
  const estimatedTokens = estimateConversationTokens(systemText, turns);

  const stream = streamWithFallback({
    ai: routedAi,
    needsImages: imgs.length > 0,
    estimatedTokens,
    cooldowns: studioCooldowns,
    signal,
    streamCandidate: async function* (candidate, attemptSignal) {
      let effectiveSpec = candidate.spec;
      if (candidate.config.provider === "ollama") {
        const base =
          candidate.config.baseUrl || candidate.spec.baseUrl || "http://127.0.0.1:11434";
        const cacheKey = `${base}:${candidate.spec.id}`;
        let cachedCtx = studioOllamaContextCache.get(cacheKey);
        if (cachedCtx === undefined) {
          const caps = await probeOllamaCapabilities(base, candidate.spec.id, attemptSignal);
          if (caps.contextWindow) {
            studioOllamaContextCache.set(cacheKey, caps.contextWindow);
            cachedCtx = caps.contextWindow;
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
        if (cachedCtx) {
          effectiveSpec = { ...effectiveSpec, contextWindow: cachedCtx };
        }
      }
      yield* streamProviderTurn({
        ai: candidate.config,
        spec: effectiveSpec,
        systemText,
        turns,
        tools: [],
        signal: attemptSignal,
      });
    },
  });

  const reply = await (async () => {
    const { collectStreamedTurn } = await import("../agent/models");
    return collectStreamedTurn(stream);
  })();
  return reply.text.trim() || "No response returned from AI.";
}
