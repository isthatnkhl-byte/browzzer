import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  formatAttachmentsForModel,
  ingestAttachmentPaths,
  inspectZipBuffer,
} from "../electron/main/agent/attachments";

function buildStoredAndDeflatedZip(
  entries: Array<{ name: string; content: string; deflate?: boolean }>
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.from(entry.content, "utf8");
    const compressed = entry.deflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const method = entry.deflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, nameBuf, compressed);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

describe("Chat Attachment Ingestion (Files, Images, Folders, ZIPs)", () => {
  it("ingests files, images, folders, and ZIP archives safely and formats prompt XML", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bwz-att-"));
    try {
      const subDir = path.join(tmpDir, "project");
      fs.mkdirSync(subDir, { recursive: true });
      const textFile = path.join(subDir, "notes.md");
      fs.writeFileSync(textFile, "# Architecture\nUses strict IPC bounds.\n", "utf8");

      const pngFile = path.join(tmpDir, "sample.png");
      // Minimal valid 1x1 PNG header bytes
      const pngBytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00,
      ]);
      fs.writeFileSync(pngFile, pngBytes);

      const zipFile = path.join(tmpDir, "bundle.zip");
      const zipBuf = buildStoredAndDeflatedZip([
        { name: "src/app.ts", content: "export const ready = true;", deflate: true },
        { name: "../../evil.txt", content: "traversal", deflate: false },
      ]);
      fs.writeFileSync(zipFile, zipBuf);

      const inspectedZip = inspectZipBuffer(zipBuf);
      expect(inspectedZip.entryNames).toContain("src/app.ts");
      expect(inspectedZip.entryNames.some((n) => n.includes(".."))).toBe(false);
      expect(inspectedZip.previews.join("\n")).toContain("export const ready = true;");

      const results = ingestAttachmentPaths([textFile, pngFile, subDir, zipFile]);
      expect(results).toHaveLength(4);
      expect(results[0]!.kind).toBe("file");
      expect(results[0]!.textContext).toContain("strict IPC bounds");
      expect(results[1]!.kind).toBe("image");
      expect(results[1]!.mimeType).toBe("image/png");
      expect(results[1]!.imageBase64).toBe(pngBytes.toString("base64"));
      expect(results[2]!.kind).toBe("folder");
      expect(results[2]!.fileCount).toBe(1);
      expect(results[2]!.textContext).toContain("notes.md");
      expect(results[3]!.kind).toBe("zip");
      expect(results[3]!.textContext).toContain("export const ready = true;");

      const xml = formatAttachmentsForModel(results);
      expect(xml).toContain('<attached_resources count="4">');
      expect(xml).toContain('kind="folder"');
      expect(xml).toContain('kind="zip"');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
