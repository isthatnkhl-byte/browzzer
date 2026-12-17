import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseCsvText,
  parseDocxBuffer,
  parsePptxBuffer,
  parseXlsxBuffer,
  type ParsedDocxBlock,
  type ParsedSheetTabView,
  type ParsedSlideView,
} from "./officeFormats";

export type ReaderDocKind =
  | "markdown"
  | "docx"
  | "pptx"
  | "sheet"
  | "json"
  | "text";

export interface ReaderDocumentPayload {
  source: string;
  fileName: string;
  ext: string;
  kind: ReaderDocKind;
  sizeBytes: number;
  isLocalWritable: boolean;
  resolvedLocalPath?: string;
  textContent?: string;
  slides?: ParsedSlideView[];
  docxBlocks?: ParsedDocxBlock[];
  sheets?: ParsedSheetTabView[];
}

export interface ReaderRecentEntry {
  source: string;
  fileName: string;
  kind: ReaderDocKind;
  lastOpenedAt: number;
}

export const ALL_READER_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".docx",
  ".pptx",
  ".xlsx",
  ".csv",
  ".tsv",
  ".json",
  ".txt",
  ".log",
  ".yaml",
  ".yml",
]);

export const AUTO_OPEN_READER_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".docx",
  ".pptx",
  ".xlsx",
  ".csv",
]);

const MAX_READER_BYTES = 50 * 1024 * 1024;

export function getReaderExtension(target: string): string {
  const clean = (target || "").trim();
  if (!clean) return "";
  try {
    if (/^(https?|file):/i.test(clean)) {
      const parsed = new URL(clean);
      return path.extname(decodeURIComponent(parsed.pathname)).toLowerCase();
    }
  } catch {
    // Fallback
  }
  return path.extname(clean.split(/[?#]/)[0]).toLowerCase();
}

export function isReaderSupportedDocument(
  target: string,
  opts?: { remoteOnlyRich?: boolean },
): boolean {
  const clean = (target || "").trim();
  if (!clean || clean.toLowerCase().startsWith("browzzer://")) return false;
  const ext = getReaderExtension(clean);
  if (!ext) return false;
  if (opts?.remoteOnlyRich && /^https?:/i.test(clean)) {
    return AUTO_OPEN_READER_EXTENSIONS.has(ext);
  }
  return ALL_READER_EXTENSIONS.has(ext);
}

export function buildReaderUrl(target: string): string {
  return `browzzer://reader?file=${encodeURIComponent(target)}`;
}

export function extractReaderFileFromUrl(readerUrl: string): string | null {
  try {
    const qIdx = readerUrl.indexOf("?");
    if (qIdx === -1) return null;
    const params = new URLSearchParams(readerUrl.slice(qIdx + 1));
    const file = params.get("file");
    return file && file.trim() ? file.trim() : null;
  } catch {
    return null;
  }
}

export function detectReaderKind(ext: string): ReaderDocKind {
  switch (ext.toLowerCase()) {
    case ".md":
    case ".markdown":
    case ".mdx":
      return "markdown";
    case ".docx":
      return "docx";
    case ".pptx":
      return "pptx";
    case ".xlsx":
    case ".csv":
    case ".tsv":
      return "sheet";
    case ".json":
      return "json";
    default:
      return "text";
  }
}

function resolveLocalPath(rawSource: string): string {
  if (/^file:\/\//i.test(rawSource)) {
    const u = new URL(rawSource);
    u.search = "";
    u.hash = "";
    return fileURLToPath(u.href);
  }
  return path.resolve(rawSource);
}

export async function loadReaderDocument(sourceInput: string): Promise<ReaderDocumentPayload> {
  const rawSource = (sourceInput || "").trim();
  if (!rawSource) {
    throw new Error("No file path or URL provided.");
  }

  let buf: Buffer;
  let fileName: string;
  let ext: string;
  let resolvedLocalPath: string | undefined;

  if (/^https?:\/\//i.test(rawSource)) {
    const res = await fetch(rawSource, { redirect: "follow" });
    if (!res.ok) {
      throw new Error(`Failed to fetch file (HTTP ${res.status}).`);
    }
    const arr = await res.arrayBuffer();
    if (arr.byteLength > MAX_READER_BYTES) {
      throw new Error("File exceeds 50 MB Reader limit.");
    }
    buf = Buffer.from(arr);
    const parsedUrl = new URL(rawSource);
    fileName = path.basename(decodeURIComponent(parsedUrl.pathname)) || "document";
    ext = path.extname(fileName).toLowerCase();
    if (!ext) {
      const ct = (res.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("spreadsheetml")) ext = ".xlsx";
      else if (ct.includes("presentationml")) ext = ".pptx";
      else if (ct.includes("wordprocessingml")) ext = ".docx";
      else if (ct.includes("markdown")) ext = ".md";
      else if (ct.includes("csv")) ext = ".csv";
      else if (ct.includes("json")) ext = ".json";
      else ext = ".txt";
    }
  } else {
    const localPath = resolveLocalPath(rawSource);
    if (!fs.existsSync(localPath)) {
      throw new Error(`File not found: ${localPath}`);
    }
    const stat = fs.statSync(localPath);
    if (!stat.isFile()) {
      throw new Error(`Target is not a file: ${localPath}`);
    }
    if (stat.size > MAX_READER_BYTES) {
      throw new Error("File exceeds 50 MB Reader limit.");
    }
    buf = fs.readFileSync(localPath);
    fileName = path.basename(localPath);
    ext = path.extname(localPath).toLowerCase();
    resolvedLocalPath = localPath;
  }

  const kind = detectReaderKind(ext);
  const base: ReaderDocumentPayload = {
    source: rawSource,
    fileName,
    ext,
    kind,
    sizeBytes: buf.length,
    isLocalWritable:
      Boolean(resolvedLocalPath) &&
      (kind === "markdown" ||
        kind === "text" ||
        kind === "json" ||
        kind === "docx" ||
        kind === "pptx" ||
        kind === "sheet"),
    ...(resolvedLocalPath ? { resolvedLocalPath } : {}),
  };

  if (kind === "pptx") {
    const parsed = parsePptxBuffer(buf);
    return { ...base, slides: parsed.slides, textContent: parsed.textContent };
  }
  if (kind === "docx") {
    const parsed = parseDocxBuffer(buf);
    return { ...base, docxBlocks: parsed.blocks, textContent: parsed.textContent };
  }
  if (kind === "sheet") {
    if (ext === ".xlsx") {
      const parsed = parseXlsxBuffer(buf);
      return { ...base, sheets: parsed.sheets, textContent: parsed.textContent };
    }
    const textContent = buf.toString("utf8");
    const delim: "," | "\t" = ext === ".tsv" ? "\t" : ",";
    const rows = parseCsvText(textContent, delim);
    return {
      ...base,
      textContent,
      sheets: [{ name: fileName, rows }],
    };
  }

  return {
    ...base,
    textContent: buf.toString("utf8"),
  };
}

export class FileReaderRecentStore {
  private readonly filePath: string;
  private records = new Map<string, ReaderRecentEntry>();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "file-reader-recent.json");
    this.load();
  }

  private normalizeKey(source: string): string {
    return (source || "").trim().toLowerCase();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as ReaderRecentEntry[];
      if (Array.isArray(raw)) {
        for (const item of raw) {
          if (item?.source) this.records.set(this.normalizeKey(item.source), item);
        }
      }
    } catch {
      // Ignore corrupt recent index
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const list = [...this.records.values()]
        .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
        .slice(0, 40);
      fs.writeFileSync(this.filePath, JSON.stringify(list, null, 2), "utf8");
    } catch {
      // Non-fatal
    }
  }

  touch(entry: ReaderRecentEntry): void {
    this.records.set(this.normalizeKey(entry.source), entry);
    this.save();
  }

  listRecent(limit = 18): ReaderRecentEntry[] {
    return [...this.records.values()]
      .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
      .slice(0, limit);
  }
}
