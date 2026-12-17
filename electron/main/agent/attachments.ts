import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import type { ChatAttachmentKind, ChatAttachmentSummary } from "../../../shared/types";

const MAX_ATTACHMENT_COUNT = 12;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_CHARS_PER_ATTACHMENT = 20_000;
const MAX_ZIP_ENTRIES = 200;
const MAX_ZIP_TOTAL_DECOMPRESSED_BYTES = 1024 * 1024;
const MAX_FOLDER_DEPTH = 4;
const MAX_FOLDER_ENTRIES = 200;

const IMAGE_MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".csv",
  ".tsv",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".cs",
  ".cpp",
  ".c",
  ".h",
  ".sql",
  ".sh",
  ".ps1",
  ".env",
  ".log",
  ".ini",
  ".cfg",
]);

function looksUtf8Text(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  let suspicious = 0;
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i]!;
    if (b === 0) return false;
    if (b < 9 || (b > 13 && b < 32 && b !== 27)) suspicious += 1;
  }
  return sample.length === 0 || suspicious / sample.length < 0.05;
}

function readBoundedText(buf: Buffer, maxChars = MAX_TEXT_CHARS_PER_ATTACHMENT): string {
  const raw = buf.toString("utf8").replace(/\u0000/g, "");
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}\n... [truncated ${raw.length - maxChars} chars]`;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface ParsedZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

/**
 * Safely reads a standard PKZIP central directory and extracts bounded UTF-8 text previews
 * for archival inspection without spawning external processes or writing temp files.
 */
export function inspectZipBuffer(buf: Buffer): {
  totalEntries: number;
  entryNames: string[];
  previews: string[];
} {
  // Search backwards for End of Central Directory record (PK\x05\x06) within last 66KB
  const minOffset = Math.max(0, buf.length - 65_558);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive (missing End of Central Directory).");
  }

  const totalEntriesReported = buf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);

  if (centralDirOffset + centralDirSize > buf.length) {
    throw new Error("Corrupted ZIP central directory bounds.");
  }

  const entries: ParsedZipEntry[] = [];
  let cursor = centralDirOffset;
  while (cursor + 46 <= centralDirOffset + centralDirSize && entries.length < MAX_ZIP_ENTRIES) {
    const sig = buf.readUInt32LE(cursor);
    if (sig !== 0x02014b50) break;
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const rawName = buf
      .subarray(cursor + 46, Math.min(buf.length, cursor + 46 + nameLen))
      .toString("utf8")
      .replace(/\\/g, "/");
    // Zip-slip hardening: reject directory traversal segments
    const normalized = path.posix.normalize(rawName).replace(/^\/+/, "");
    if (!normalized.startsWith("..") && normalized !== ".") {
      entries.push({
        name: normalized,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
    }
    cursor += 46 + nameLen + extraLen + commentLen;
  }

  const previews: string[] = [];
  let totalDecompressed = 0;
  let totalChars = 0;

  for (const entry of entries) {
    if (entry.name.endsWith("/")) continue;
    const ext = path.posix.extname(entry.name).toLowerCase();
    if (!TEXT_EXTENSIONS.has(ext) && entry.uncompressedSize > 64_000) continue;
    if (entry.uncompressedSize > 128_000) continue;
    if (totalDecompressed + entry.uncompressedSize > MAX_ZIP_TOTAL_DECOMPRESSED_BYTES) break;
    if (totalChars >= MAX_TEXT_CHARS_PER_ATTACHMENT) break;
    if (entry.localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(entry.localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = buf.readUInt16LE(entry.localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(entry.localHeaderOffset + 28);
    const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buf.length) continue;

    try {
      const slice = buf.subarray(dataStart, dataEnd);
      let fileBuf: Buffer | null = null;
      if (entry.compressionMethod === 0) {
        fileBuf = slice;
      } else if (entry.compressionMethod === 8) {
        fileBuf = zlib.inflateRawSync(slice, { maxOutputLength: 131_072 });
      }
      if (!fileBuf) continue;
      totalDecompressed += fileBuf.length;
      if (!looksUtf8Text(fileBuf)) continue;
      const snippet = readBoundedText(fileBuf, 3_200);
      const block = `--- ${entry.name} (${formatByteSize(fileBuf.length)}) ---\n${snippet}`;
      totalChars += block.length;
      previews.push(block);
    } catch {
      // Skip encrypted or unsupported ZIP entry
    }
  }

  return {
    totalEntries: Math.max(totalEntriesReported, entries.length),
    entryNames: entries.map((e) => e.name),
    previews,
  };
}

function walkFolderSummary(dirPath: string): {
  fileCount: number;
  totalBytes: number;
  treeLines: string[];
  previews: string[];
} {
  let fileCount = 0;
  let totalBytes = 0;
  const treeLines: string[] = [];
  const previews: string[] = [];
  let previewChars = 0;

  const visit = (currentDir: string, relBase: string, depth: number) => {
    if (depth > MAX_FOLDER_DEPTH || treeLines.length >= MAX_FOLDER_ENTRIES) return;
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (treeLines.length >= MAX_FOLDER_ENTRIES) break;
      if (item.name === "node_modules" || item.name === ".git" || item.name === "dist") {
        continue;
      }
      const fullPath = path.join(currentDir, item.name);
      const relPath = relBase ? `${relBase}/${item.name}` : item.name;
      if (item.isDirectory()) {
        treeLines.push(`${relPath}/`);
        visit(fullPath, relPath, depth + 1);
      } else if (item.isFile()) {
        fileCount += 1;
        let statSize = 0;
        try {
          statSize = fs.statSync(fullPath).size;
          totalBytes += statSize;
        } catch {
          // Ignore unreadable stat
        }
        treeLines.push(`${relPath} (${formatByteSize(statSize)})`);
        const ext = path.extname(item.name).toLowerCase();
        if (
          previewChars < MAX_TEXT_CHARS_PER_ATTACHMENT &&
          statSize > 0 &&
          statSize <= 128_000 &&
          (TEXT_EXTENSIONS.has(ext) || item.name === "README" || item.name === "Dockerfile")
        ) {
          try {
            const raw = fs.readFileSync(fullPath);
            if (looksUtf8Text(raw)) {
              const snippet = readBoundedText(raw, 2_800);
              const block = `--- ${relPath} ---\n${snippet}`;
              previewChars += block.length;
              previews.push(block);
            }
          } catch {
            // Skip unreadable file
          }
        }
      }
    }
  };

  visit(dirPath, "", 0);
  return { fileCount, totalBytes, treeLines, previews };
}

export function ingestAttachmentPaths(paths: string[]): ChatAttachmentSummary[] {
  const results: ChatAttachmentSummary[] = [];
  for (const rawPath of paths.slice(0, MAX_ATTACHMENT_COUNT)) {
    const resolved = path.resolve(String(rawPath || "").trim());
    if (!resolved || !fs.existsSync(resolved)) continue;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      continue;
    }

    const baseName = path.basename(resolved) || resolved;
    const id = crypto.randomUUID();

    if (stat.isDirectory()) {
      const folder = walkFolderSummary(resolved);
      const parts = [
        `Folder path: ${resolved}`,
        `Files indexed: ${folder.fileCount}`,
        `Tree (${folder.treeLines.length} entries):\n${folder.treeLines.join("\n")}`,
        ...(folder.previews.length ? [`Readable file previews:\n${folder.previews.join("\n\n")}`] : []),
      ];
      results.push({
        id,
        kind: "folder",
        name: baseName,
        path: resolved,
        sizeBytes: folder.totalBytes,
        fileCount: folder.fileCount,
        summary: `${folder.fileCount} files`,
        textContext: parts.join("\n\n").slice(0, MAX_TEXT_CHARS_PER_ATTACHMENT),
      });
      continue;
    }

    if (!stat.isFile()) continue;

    const ext = path.extname(resolved).toLowerCase();
    const imageMime = IMAGE_MIME_MAP[ext];
    if (imageMime) {
      if (stat.size > MAX_IMAGE_BYTES) {
        results.push({
          id,
          kind: "image",
          name: baseName,
          path: resolved,
          sizeBytes: stat.size,
          mimeType: imageMime,
          summary: `Too large for inline vision (${formatByteSize(stat.size)})`,
        });
        continue;
      }
      const raw = fs.readFileSync(resolved);
      results.push({
        id,
        kind: "image",
        name: baseName,
        path: resolved,
        sizeBytes: stat.size,
        mimeType: imageMime,
        summary: formatByteSize(stat.size),
        imageBase64: raw.toString("base64"),
      });
      continue;
    }

    if (ext === ".zip") {
      try {
        const raw = fs.readFileSync(resolved);
        const zip = inspectZipBuffer(raw);
        const parts = [
          `ZIP archive: ${baseName} (${formatByteSize(stat.size)}, ${zip.totalEntries} entries)`,
          `Archive contents:\n${zip.entryNames.join("\n")}`,
          ...(zip.previews.length ? [`Extracted text previews:\n${zip.previews.join("\n\n")}`] : []),
        ];
        results.push({
          id,
          kind: "zip",
          name: baseName,
          path: resolved,
          sizeBytes: stat.size,
          mimeType: "application/zip",
          fileCount: zip.totalEntries,
          summary: `${zip.totalEntries} items`,
          textContext: parts.join("\n\n").slice(0, MAX_TEXT_CHARS_PER_ATTACHMENT),
        });
      } catch (err) {
        results.push({
          id,
          kind: "zip",
          name: baseName,
          path: resolved,
          sizeBytes: stat.size,
          mimeType: "application/zip",
          summary: err instanceof Error ? err.message : "Could not inspect archive",
        });
      }
      continue;
    }

    // Generic document / code / binary file
    let kind: ChatAttachmentKind = "file";
    let textContext: string | undefined;
    if (stat.size <= 512_000) {
      try {
        const raw = fs.readFileSync(resolved);
        if (TEXT_EXTENSIONS.has(ext) || looksUtf8Text(raw)) {
          textContext = `File: ${resolved} (${formatByteSize(stat.size)})\n${readBoundedText(raw)}`;
        }
      } catch {
        // Ignore unreadable text extraction
      }
    }

    results.push({
      id,
      kind,
      name: baseName,
      path: resolved,
      sizeBytes: stat.size,
      summary: formatByteSize(stat.size),
      ...(textContext ? { textContext } : {}),
    });
  }

  return results;
}

export function formatAttachmentsForModel(attachments?: ChatAttachmentSummary[]): string {
  if (!attachments || attachments.length === 0) return "";
  const blocks = attachments.map((att, idx) => {
    const meta = [
      `index="${idx + 1}"`,
      `kind="${att.kind}"`,
      `name="${att.name.replace(/"/g, "'")}"`,
      ...(att.path ? [`path="${att.path.replace(/"/g, "'")}"`] : []),
      `size="${att.sizeBytes}"`,
    ].join(" ");
    const body = att.textContext
      ? att.textContext
      : att.kind === "image"
        ? `Attached image (${att.mimeType ?? "image"}, ${formatByteSize(att.sizeBytes)}).`
        : `Attached binary file (${formatByteSize(att.sizeBytes)}).`;
    return `<attachment ${meta}>\n${body}\n</attachment>`;
  });
  return `<attached_resources count="${attachments.length}">\n${blocks.join("\n\n")}\n</attached_resources>`;
}
