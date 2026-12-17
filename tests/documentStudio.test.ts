import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildStudioUrl,
  DocumentStudioStore,
  extractStudioFileFromUrl,
  findPdfHeaderOffset,
  isStudioSupportedDocument,
  loadStudioDocument,
} from "../electron/main/browser/documentStudio";
import {
  buildReaderUrl,
  isReaderSupportedDocument,
} from "../electron/main/documents/filePreview";
import {
  parseCsvText,
  parseDocxBuffer,
  parsePptxBuffer,
} from "../electron/main/documents/officeFormats";
import {
  isDedicatedInternalRoute,
  normalizeNavigationInput,
} from "../electron/main/browser/urlUtils";
import {
  detectAndKnockoutPaperBackground,
  eraseMarksWithBrush,
  eraseMarksWithRect,
  knockoutNearWhiteBackground,
  type StudioMarkItem,
} from "../src/components/studioGeometry";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-studio-test-"));
  tempDirs.push(dir);
  return dir;
}

function buildMinimalZip(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const payload = zlib.deflateRawSync(e.content);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(payload.length, 18);
    lh.writeUInt32LE(e.content.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, payload);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(e.content.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += 30 + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Browzzer PDF Studio (browzzer://tools) & Dedicated File Reader (browzzer://reader)", () => {
  it("routes PDFs strictly to PDF Studio and Markdown/Office/Sheet files to browzzer://reader", async () => {
    expect(isStudioSupportedDocument("C:\\Docs\\Quarter-Report.PDF")).toBe(true);
    expect(isStudioSupportedDocument("file:///C:/notes/Architecture.md")).toBe(false);
    expect(isStudioSupportedDocument("https://example.com/slides/Deck.pptx", { remoteOnlyRich: true })).toBe(false);

    expect(isReaderSupportedDocument("file:///C:/notes/Architecture.md")).toBe(true);
    expect(isReaderSupportedDocument("https://example.com/slides/Deck.pptx", { remoteOnlyRich: true })).toBe(true);
    expect(isReaderSupportedDocument("https://api.example.com/v1/users.json", { remoteOnlyRich: true })).toBe(false);
    expect(isReaderSupportedDocument("https://example.com/index.html", { remoteOnlyRich: true })).toBe(false);

    expect(normalizeNavigationInput("C:\\Users\\Demo\\Spec.pdf")).toBe(buildStudioUrl("C:\\Users\\Demo\\Spec.pdf"));
    expect(normalizeNavigationInput("C:\\Users\\Demo\\Slides.pptx")).toBe(buildReaderUrl("C:\\Users\\Demo\\Slides.pptx"));
    expect(extractStudioFileFromUrl(buildStudioUrl("abc.pdf"))).toBe("abc.pdf");
    expect(isDedicatedInternalRoute("browzzer://tools?file=abc.pdf")).toBe(true);
    expect(isDedicatedInternalRoute("browzzer://reader?file=notes.md")).toBe(true);

    // Leading garbage before %PDF- is cleanly stripped so universal PDFs open reliably
    const dir = makeTempDir();
    const paddedPdfPath = path.join(dir, "leading-bom.pdf");
    fs.writeFileSync(paddedPdfPath, Buffer.from("\uFEFF   \n%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF"));
    expect(findPdfHeaderOffset(fs.readFileSync(paddedPdfPath))).toBeGreaterThan(0);
    const loadedPdf = await loadStudioDocument(paddedPdfPath);
    expect(Buffer.from(loadedPdf.pdfBytes).subarray(0, 5).toString("ascii")).toBe("%PDF-");
  });

  it("parses .pptx slides & speaker notes cleanly", () => {
    const pptxBuf = buildMinimalZip([
      {
        name: "ppt/slides/slide1.xml",
        content: Buffer.from(
          `<p:sld><a:p><a:r><a:t>Browzzer Launch</a:t></a:r></a:p><a:p><a:r><a:t>Fast Studio Workspace</a:t></a:r></a:p></p:sld>`,
        ),
      },
      {
        name: "ppt/notesSlides/notesSlide1.xml",
        content: Buffer.from(`<p:notes><a:p><a:r><a:t>Demo PDF and PPTX annotations</a:t></a:r></a:p></p:notes>`),
      },
    ]);

    const parsed = parsePptxBuffer(pptxBuf);
    expect(parsed.slides).toHaveLength(1);
    expect(parsed.slides[0].title).toBe("Browzzer Launch");
    expect(parsed.slides[0].bullets).toEqual(["Fast Studio Workspace"]);
    expect(parsed.slides[0].notes).toBe("Demo PDF and PPTX annotations");
  });

  it("parses .docx headings, paragraphs, and lists cleanly", () => {
    const docxBuf = buildMinimalZip([
      {
        name: "word/document.xml",
        content: Buffer.from(
          `<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Design Spec</w:t></w:r></w:p><w:p><w:pPr><w:numPr/></w:pPr><w:r><w:t>Supports offline summary</w:t></w:r></w:p></w:body></w:document>`,
        ),
      },
    ]);

    const parsed = parseDocxBuffer(docxBuf);
    expect(parsed.blocks.map((b) => ({ kind: b.kind, text: b.text }))).toEqual([
      { kind: "h1", text: "Design Spec" },
      { kind: "li", text: "Supports offline summary" },
    ]);
  });

  it("parses CSV and persists PDF annotations/bookmarks in DocumentStudioStore", () => {
    const csv = parseCsvText('Name,Score\n"Alice, A.",98\nBob,92', ",");
    expect(csv[0]).toEqual(["Name", "Score"]);
    expect(csv[1]).toEqual(["Alice, A.", "98"]);

    const dir = makeTempDir();
    const store = new DocumentStudioStore(dir);
    store.saveState({
      source: "C:\\tmp\\spec.pdf",
      fileName: "spec.pdf",
      kind: "pdf",
      lastOpenedAt: 1000,
      bookmarkedPages: [1, 3],
      notes: "Review security section",
      marks: [
        {
          id: "m1",
          page: 1,
          tool: "highlight",
          color: "#f59e0b",
          strokeWidth: 3,
          rect: { x: 0.1, y: 0.2, w: 0.4, h: 0.05 },
          createdAt: 1000,
        },
      ],
    });

    const reloaded = new DocumentStudioStore(dir);
    const saved = reloaded.getState("C:\\tmp\\spec.pdf");
    expect(saved?.bookmarkedPages).toEqual([1, 3]);
    expect(saved?.marks).toHaveLength(1);
    expect(reloaded.listRecent()).toHaveLength(1);
  });

  it("partially erases brush & area selections instead of deleting whole elements", () => {
    const marks: StudioMarkItem[] = [
      {
        id: "hl-1",
        page: 1,
        tool: "highlight",
        color: "#f59e0b",
        strokeWidth: 3,
        points: [
          { x: 0.1, y: 0.5 },
          { x: 0.9, y: 0.5 },
        ],
        createdAt: 1000,
      },
      {
        id: "pen-p2",
        page: 2,
        tool: "pen",
        color: "#06b6d4",
        strokeWidth: 2,
        points: [
          { x: 0.1, y: 0.2 },
          { x: 0.8, y: 0.2 },
        ],
        createdAt: 1001,
      },
    ];

    // Brush across middle of hl-1 on page 1 -> splits hl-1 into left and right surviving segments
    const afterBrush = eraseMarksWithBrush(
      marks,
      1,
      [
        { x: 0.5, y: 0.45 },
        { x: 0.5, y: 0.55 },
      ],
      0.03,
    );
    const p1Parts = afterBrush.filter((m) => m.page === 1);
    expect(p1Parts).toHaveLength(2);
    expect(p1Parts[0].points![p1Parts[0].points!.length - 1].x).toBeLessThan(0.5);
    expect(p1Parts[1].points![0].x).toBeGreaterThan(0.5);
    // Page 2 mark remains completely untouched
    expect(afterBrush.find((m) => m.id === "pen-p2")).toBeDefined();

    // Red rectangle area erase on left portion of p1Parts -> leaves right half intact
    const afterRect = eraseMarksWithRect(afterBrush, 1, { x: 0.0, y: 0.4, w: 0.6, h: 0.2 });
    const remainingP1 = afterRect.filter((m) => m.page === 1);
    expect(remainingP1).toHaveLength(1);
    expect(remainingP1[0].points![0].x).toBeGreaterThan(0.59);
  });

  it("knocks out near-white embedded image backgrounds while keeping dark & colored lines opaque", () => {
    const rgba = new Uint8ClampedArray([
      255, 255, 255, 255, // pure white background inside diagram -> alpha 0
      245, 244, 245, 255, // near-white JPEG artifact -> faded transparent
      20, 20, 20, 255,    // black chemical ring bond -> stays 255
      30, 120, 245, 255,  // saturated blue diagram line -> stays 255
    ]);
    knockoutNearWhiteBackground(rgba);
    expect(rgba[3]).toBe(0);
    expect(rgba[7]).toBeLessThan(80);
    expect(rgba[11]).toBe(255);
    expect(rgba[15]).toBe(255);
  });

  it("detects any dominant perimeter background color (e.g. dark navy slide) and knocks it out cleanly", () => {
    const w = 10;
    const h = 10;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = (y * w + x) * 4;
        // Center 2x2 is crisp white text/diagram over a #1e293b dark navy slide
        if (x >= 4 && x <= 5 && y >= 4 && y <= 5) {
          rgba[i] = 255;
          rgba[i + 1] = 255;
          rgba[i + 2] = 255;
          rgba[i + 3] = 255;
        } else {
          rgba[i] = 30;
          rgba[i + 1] = 41;
          rgba[i + 2] = 59;
          rgba[i + 3] = 255;
        }
      }
    }
    const bgCss = detectAndKnockoutPaperBackground(rgba, w, h);
    expect(bgCss).toBe("rgb(30, 41, 59)");
    // Outer background becomes transparent so Layer 1 renders rgb(30,41,59) and Layer 2 renders highlight
    expect(rgba[3]).toBe(0);
    // Center white text stays 100% opaque above the highlight!
    const centerIdx = (4 * w + 4) * 4;
    expect(rgba[centerIdx + 3]).toBe(255);
  });
});
