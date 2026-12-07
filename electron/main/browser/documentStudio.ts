import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import type { BrowserSettings } from "../../../shared/types";

export type StudioDocKind =
  | "pdf"
  | "pptx"
  | "docx"
  | "markdown"
  | "csv"
  | "json"
  | "text";

export interface StudioSlide {
  index: number;
  title: string;
  bullets: string[];
  notes?: string;
}

export interface StudioDocxBlock {
  kind: "h1" | "h2" | "h3" | "p" | "li" | "table";
  text?: string;
  rows?: string[][];
}

export interface StudioDocumentPayload {
  source: string;
  fileName: string;
  ext: string;
  kind: StudioDocKind;
  sizeBytes: number;
  pdfBase64?: string;
  textContent?: string;
  slides?: StudioSlide[];
  docxBlocks?: StudioDocxBlock[];
  csvData?: { headers: string[]; rows: string[][] };
}

export interface StudioAnnotationMark {
  id: string;
  page: number; // 1-based page or slide index
  tool: "highlight" | "pen" | "underline" | "rect" | "note";
  color: string;
  strokeWidth: number;
  // Normalized 0..1 coordinates so annotations scale cleanly across zoom levels
  points?: Array<{ x: number; y: number }>;
  rect?: { x: number; y: number; w: number; h: number };
  text?: string;
  createdAt: number;
}

export interface StudioDocumentState {
  source: string;
  fileName: string;
  kind: StudioDocKind;
  lastOpenedAt: number;
  bookmarkedPages: number[];
  notes: string;
  marks: StudioAnnotationMark[];
}

export const ALL_STUDIO_EXTENSIONS = new Set([
  ".pdf",
  ".md",
  ".markdown",
  ".mdx",
  ".pptx",
  ".docx",
  ".txt",
  ".log",
  ".csv",
  ".tsv",
  ".json",
  ".yaml",
  ".yml",
  ".xml",
  ".rtf",
]);

// Remote http(s) URLs auto-open in Studio for rich document formats (not plain .json/.txt/.xml web endpoints)
const AUTO_OPEN_REMOTE_EXTENSIONS = new Set([
  ".pdf",
  ".pptx",
  ".docx",
  ".md",
  ".markdown",
  ".csv",
]);

const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;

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

export function isStudioSupportedDocument(target: string, opts?: { remoteOnlyRich?: boolean }): boolean {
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

export function detectStudioKind(ext: string): StudioDocKind {
  switch (ext.toLowerCase()) {
    case ".pdf":
      return "pdf";
    case ".pptx":
      return "pptx";
    case ".docx":
      return "docx";
    case ".md":
    case ".markdown":
    case ".mdx":
      return "markdown";
    case ".csv":
    case ".tsv":
      return "csv";
    case ".json":
      return "json";
    default:
      return "text";
  }
}

/**
 * Reads all file entries from a ZIP buffer in memory using central directory headers.
 */
export function readZipEntriesFromBuffer(zipBuf: Buffer): Map<string, Buffer> {
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65558);
  for (let i = zipBuf.length - 22; i >= minOffset; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid Office archive: missing ZIP end-of-central-directory.");
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const entries = new Map<string, Buffer>();

  let cursor = cdOffset;
  let totalUncompressed = 0;
  const MAX_UNCOMPRESSED = 120 * 1024 * 1024;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > zipBuf.length || zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      break;
    }
    const method = zipBuf.readUInt16LE(cursor + 10);
    const compressedSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuf.readUInt32LE(cursor + 24);
    const fileNameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(cursor + 42);

    const name = zipBuf
      .toString("utf8", cursor + 46, cursor + 46 + fileNameLen)
      .replace(/\\/g, "/");
    cursor += 46 + fileNameLen + extraLen + commentLen;

    if (!name || name.endsWith("/")) continue;
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_UNCOMPRESSED) {
      throw new Error("Archive exceeds safe uncompressed size limit.");
    }

    if (
      localHeaderOffset + 30 > zipBuf.length ||
      zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      continue;
    }
    const lFileNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lFileNameLen + lExtraLen;
    if (dataStart + compressedSize > zipBuf.length) continue;

    const slice = zipBuf.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) {
      entries.set(name, Buffer.from(slice));
    } else if (method === 8) {
      entries.set(name, zlib.inflateRawSync(slice, { maxOutputLength: 48 * 1024 * 1024 }));
    }
  }
  return entries;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function extractParagraphsFromXml(xml: string, pTag: string, tTag: string): string[] {
  const out: string[] = [];
  const pRegex = new RegExp(`<${pTag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${pTag}>`, "g");
  const tRegex = new RegExp(`<${tTag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tTag}>`, "g");
  let pMatch: RegExpExecArray | null;
  while ((pMatch = pRegex.exec(xml)) !== null) {
    const inner = pMatch[1];
    const parts: string[] = [];
    let tMatch: RegExpExecArray | null;
    tRegex.lastIndex = 0;
    while ((tMatch = tRegex.exec(inner)) !== null) {
      parts.push(decodeXmlEntities(tMatch[1]));
    }
    const line = parts.join("").replace(/\s+/g, " ").trim();
    if (line) out.push(line);
  }
  return out;
}

export function parsePptxBuffer(buf: Buffer): { slides: StudioSlide[]; textContent: string } {
  const entries = readZipEntriesFromBuffer(buf);
  const slideKeys = [...entries.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml/i)?.[1] ?? 0);
      const nb = Number(b.match(/slide(\d+)\.xml/i)?.[1] ?? 0);
      return na - nb;
    });

  const slides: StudioSlide[] = [];
  const allText: string[] = [];

  for (const key of slideKeys) {
    const num = Number(key.match(/slide(\d+)\.xml/i)?.[1] ?? slides.length + 1);
    const xml = entries.get(key)?.toString("utf8") ?? "";
    const paragraphs = extractParagraphsFromXml(xml, "a:p", "a:t");
    const title = paragraphs[0] ?? `Slide ${num}`;
    const bullets = paragraphs.slice(1);

    const notesKey = `ppt/notesSlides/notesSlide${num}.xml`;
    const notesXml = entries.get(notesKey)?.toString("utf8");
    const notes = notesXml
      ? extractParagraphsFromXml(notesXml, "a:p", "a:t")
          .filter((line) => line !== String(num))
          .join("\n")
      : undefined;

    slides.push({ index: num, title, bullets, notes: notes || undefined });
    allText.push(`# Slide ${num}: ${title}`);
    for (const b of bullets) allText.push(`- ${b}`);
    if (notes) allText.push(`Notes: ${notes}`);
  }

  return { slides, textContent: allText.join("\n") };
}

export function parseDocxBuffer(buf: Buffer): { blocks: StudioDocxBlock[]; textContent: string } {
  const entries = readZipEntriesFromBuffer(buf);
  const docXml = entries.get("word/document.xml")?.toString("utf8") ?? "";
  if (!docXml) {
    throw new Error("Invalid .docx file: missing word/document.xml.");
  }

  const blocks: StudioDocxBlock[] = [];
  const allText: string[] = [];
  const pRegex = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g;
  const tRegex = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;

  let m: RegExpExecArray | null;
  while ((m = pRegex.exec(docXml)) !== null) {
    const inner = m[1];
    const parts: string[] = [];
    let tm: RegExpExecArray | null;
    tRegex.lastIndex = 0;
    while ((tm = tRegex.exec(inner)) !== null) {
      parts.push(decodeXmlEntities(tm[1]));
    }
    const text = parts.join("").replace(/\s+/g, " ").trim();
    if (!text) continue;

    const styleMatch = inner.match(/<w:pStyle\s+w:val="([^"]+)"/i);
    const style = (styleMatch?.[1] ?? "").toLowerCase();
    const isList = /<w:numPr[\s/>]/i.test(inner);

    let kind: StudioDocxBlock["kind"] = "p";
    if (style.includes("heading1") || style === "title") kind = "h1";
    else if (style.includes("heading2") || style === "subtitle") kind = "h2";
    else if (style.includes("heading3") || style.includes("heading4")) kind = "h3";
    else if (isList) kind = "li";

    blocks.push({ kind, text });
    allText.push(kind === "li" ? `- ${text}` : text);
  }

  return { blocks, textContent: allText.join("\n") };
}

export function parseCsvText(raw: string, delimiter: "," | "\t"): { headers: string[]; rows: string[][] } {
  const lines = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n").filter((l) => l.length > 0);
  const parseLine = (line: string): string[] => {
    if (delimiter === "\t") return line.split("\t").map((c) => c.trim());
    const cells: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === delimiter && !inQuotes) {
        cells.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    return cells;
  };

  if (lines.length === 0) return { headers: [], rows: [] };
  const headers = parseLine(lines[0]);
  const rows = lines.slice(1, 2001).map(parseLine);
  return { headers, rows };
}

export function parseRtfToPlainText(rtf: string): string {
  return rtf
    .replace(/\\par[d]? ?/g, "\n")
    .replace(/\\tab ?/g, "\t")
    .replace(/\\'[0-9a-fA-F]{2}/g, " ")
    .replace(/\\[a-z]+-?\d* ?/g, "")
    .replace(/[{}]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function loadStudioDocument(sourceInput: string): Promise<StudioDocumentPayload> {
  const rawSource = (sourceInput || "").trim();
  if (!rawSource) {
    throw new Error("No document path or URL provided.");
  }

  let buf: Buffer;
  let fileName: string;
  let ext: string;

  if (/^https?:\/\//i.test(rawSource)) {
    const res = await fetch(rawSource, { redirect: "follow" });
    if (!res.ok) {
      throw new Error(`Failed to fetch document (HTTP ${res.status}).`);
    }
    const arr = await res.arrayBuffer();
    if (arr.byteLength > MAX_DOCUMENT_BYTES) {
      throw new Error("Document exceeds 50 MB Studio size limit.");
    }
    buf = Buffer.from(arr);
    const parsedUrl = new URL(rawSource);
    fileName = path.basename(decodeURIComponent(parsedUrl.pathname)) || "document";
    ext = path.extname(fileName).toLowerCase();
    if (!ext) {
      const ct = (res.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("pdf")) ext = ".pdf";
      else if (ct.includes("presentationml")) ext = ".pptx";
      else if (ct.includes("wordprocessingml")) ext = ".docx";
      else if (ct.includes("markdown")) ext = ".md";
      else if (ct.includes("csv")) ext = ".csv";
      else if (ct.includes("json")) ext = ".json";
      else ext = ".txt";
    }
  } else {
    const localPath = /^file:\/\//i.test(rawSource) ? fileURLToPath(rawSource) : path.resolve(rawSource);
    if (!fs.existsSync(localPath)) {
      throw new Error(`File not found: ${localPath}`);
    }
    const stat = fs.statSync(localPath);
    if (!stat.isFile()) {
      throw new Error(`Target is not a file: ${localPath}`);
    }
    if (stat.size > MAX_DOCUMENT_BYTES) {
      throw new Error("Document exceeds 50 MB Studio size limit.");
    }
    buf = fs.readFileSync(localPath);
    fileName = path.basename(localPath);
    ext = path.extname(localPath).toLowerCase();
  }

  const kind = detectStudioKind(ext);
  const base: StudioDocumentPayload = {
    source: rawSource,
    fileName,
    ext,
    kind,
    sizeBytes: buf.length,
  };

  if (kind === "pdf") {
    return { ...base, pdfBase64: buf.toString("base64") };
  }
  if (kind === "pptx") {
    const parsed = parsePptxBuffer(buf);
    return { ...base, slides: parsed.slides, textContent: parsed.textContent };
  }
  if (kind === "docx") {
    const parsed = parseDocxBuffer(buf);
    return { ...base, docxBlocks: parsed.blocks, textContent: parsed.textContent };
  }

  let textContent = buf.toString("utf8");
  if (ext === ".rtf") {
    textContent = parseRtfToPlainText(textContent);
  }
  if (kind === "csv") {
    const delim: "," | "\t" = ext === ".tsv" ? "\t" : ",";
    return { ...base, textContent, csvData: parseCsvText(textContent, delim) };
  }
  return { ...base, textContent };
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
          if (item?.source) {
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

export async function summarizeDocumentWithAi(
  ai: BrowserSettings["ai"],
  fileName: string,
  content: string,
  question?: string,
  pageImages?: StudioPageImage[],
): Promise<string> {
  const clipped = content.slice(0, 32000);
  const imgs = Array.isArray(pageImages) ? pageImages.slice(0, 4) : [];
  const visualNote =
    imgs.length > 0
      ? `\n[Attached visual snapshots of PDF pages: ${imgs.map((i) => `Page ${i.page}`).join(", ")}. Read any diagrams, chemical structures, equations, figures, tables, or scanned text directly from these images.]`
      : "";
  const userPrompt = question?.trim()
    ? `Document: "${fileName}"${visualNote}\n\nQuestion: ${question.trim()}\n\nExtracted Text:\n${clipped}`
    : `Summarize "${fileName}" cleanly in structured Markdown:${visualNote}\n1. **TL;DR** (2-3 sentences)\n2. **Key Takeaways** (bullet points)\n3. **Action Items / Notable Details** (if any)\n\nExtracted Text:\n${clipped}`;

  if (ai.provider !== "ollama" && !ai.apiKey?.trim()) {
    throw new Error(
      `No API key configured for "${ai.provider}". Configure AI in browzzer://settings or use the instant Offline Summary.`,
    );
  }

  if (ai.provider === "gemini") {
    const model = ai.model?.trim() || "gemini-2.5-flash";
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(ai.apiKey.trim())}`;
    const parts: Array<Record<string, unknown>> = [{ text: userPrompt }];
    for (const img of imgs) {
      parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } });
    }
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
      }),
    });
    if (!res.ok) throw new Error(`Gemini API HTTP ${res.status}: ${await res.text()}`);
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") || "";
  }

  if (ai.provider === "anthropic") {
    const endpoint = `${(ai.baseUrl || "https://api.anthropic.com").replace(/\/$/, "")}/v1/messages`;
    const contentBlocks: Array<Record<string, unknown>> = imgs.map((img) => ({
      type: "image",
      source: { type: "base64", media_type: img.mimeType, data: img.base64 },
    }));
    contentBlocks.push({ type: "text", text: userPrompt });
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": ai.apiKey.trim(),
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: ai.model?.trim() || "claude-sonnet-4-20250514",
        max_tokens: 1200,
        messages: [{ role: "user", content: contentBlocks }],
      }),
    });
    if (!res.ok) throw new Error(`Anthropic API HTTP ${res.status}: ${await res.text()}`);
    const data = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
    return data.content?.map((c) => c.text ?? "").join("") || "";
  }

  const defaultBase =
    ai.provider === "ollama" ? "http://127.0.0.1:11434/v1" : "https://api.openai.com/v1";
  const endpoint = `${(ai.baseUrl || defaultBase).replace(/\/$/, "")}/chat/completions`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (ai.apiKey?.trim()) headers.Authorization = `Bearer ${ai.apiKey.trim()}`;
  const messageContent: unknown =
    imgs.length > 0
      ? [
          { type: "text", text: userPrompt },
          ...imgs.map((img) => ({
            type: "image_url",
            image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
          })),
        ]
      : userPrompt;
  const res = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: ai.model?.trim() || (ai.provider === "ollama" ? "qwen2.5:7b" : "gpt-4o-mini"),
      messages: [{ role: "user", content: messageContent }],
    }),
  });
  if (!res.ok) throw new Error(`AI API HTTP ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return data.choices?.[0]?.message?.content || "";
}
