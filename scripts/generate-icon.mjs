import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const name = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0);
  return Buffer.concat([len, name, data, crc]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function blendPixel(rgba, width, height, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= width || y >= height || a <= 0) return;
  const idx = (y * width + x) * 4;
  const srcA = Math.min(1, Math.max(0, a));
  const dstA = rgba[idx + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  rgba[idx] = Math.round((r * srcA + rgba[idx] * dstA * (1 - srcA)) / outA);
  rgba[idx + 1] = Math.round((g * srcA + rgba[idx + 1] * dstA * (1 - srcA)) / outA);
  rgba[idx + 2] = Math.round((b * srcA + rgba[idx + 2] * dstA * (1 - srcA)) / outA);
  rgba[idx + 3] = Math.round(outA * 255);
}

// Crisp ASCII block matrix: uppercase black "B" with smaller lowercase "z" beside its baseline.
const BZ_ASCII_ROWS = [
  "######.......",
  "##...##......",
  "##...##......",
  "##...##......",
  "######..#####",
  "##...##...##.",
  "##...##..##..",
  "##...##.##...",
  "######..#####",
];

/**
 * Renders a plain warm-cream rounded square with an ASCII-written black B and small z beside it.
 */
function renderBrowzzerIconPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const half = size / 2;
  const pad = size * 0.06;
  const radius = size * 0.22;
  const innerLimit = half - pad - radius;

  // Plain cream background (#F5EFE2)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = Math.max(0, Math.abs(x + 0.5 - half) - innerLimit);
      const dy = Math.max(0, Math.abs(y + 0.5 - half) - innerLimit);
      const dist = Math.hypot(dx, dy) - radius;
      if (dist <= 0.75) {
        const cov = Math.min(1, Math.max(0, 0.75 - dist));
        blendPixel(rgba, size, size, x, y, 245, 239, 226, cov);
      }
    }
  }

  const cols = BZ_ASCII_ROWS[0].length; // 12
  const rows = BZ_ASCII_ROWS.length; // 8
  const glyphW = size * 0.64;
  const glyphH = size * 0.52;
  const cellW = glyphW / cols;
  const cellH = glyphH / rows;
  const startX = (size - glyphW) * 0.5;
  const startY = (size - glyphH) * 0.5;

  for (let r = 0; r < rows; r++) {
    const rowStr = BZ_ASCII_ROWS[r];
    for (let c = 0; c < cols; c++) {
      if (rowStr[c] !== "#") continue;
      const x0 = Math.floor(startX + c * cellW);
      const x1 = Math.ceil(startX + (c + 1) * cellW);
      const y0 = Math.floor(startY + r * cellH);
      const y1 = Math.ceil(startY + (r + 1) * cellH);
      for (let py = y0; py < y1; py++) {
        for (let px = x0; px < x1; px++) {
          const covX = Math.min(1, px + 1 - (startX + c * cellW), startX + (c + 1) * cellW - px);
          const covY = Math.min(1, py + 1 - (startY + r * cellH), startY + (r + 1) * cellH - py);
          const cov = Math.max(0, Math.min(1, covX * covY));
          if (cov > 0) {
            blendPixel(rgba, size, size, px, py, 17, 17, 17, cov);
          }
        }
      }
    }
  }

  return encodePng(size, size, rgba);
}

function buildMultiSizeIco(sizes) {
  const images = sizes.map((sz) => ({ sz, png: renderBrowzzerIconPng(sz) }));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);

  const dir = Buffer.alloc(images.length * 16);
  let offset = header.length + dir.length;

  for (let i = 0; i < images.length; i++) {
    const { sz, png } = images[i];
    const base = i * 16;
    dir[base] = sz >= 256 ? 0 : sz;
    dir[base + 1] = sz >= 256 ? 0 : sz;
    dir[base + 2] = 0;
    dir[base + 3] = 0;
    dir.writeUInt16LE(1, base + 4);
    dir.writeUInt16LE(32, base + 6);
    dir.writeUInt32LE(png.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    offset += png.length;
  }

  return Buffer.concat([header, dir, ...images.map((x) => x.png)]);
}

const outDir = path.resolve(process.cwd(), "assets");
fs.mkdirSync(outDir, { recursive: true });
const icoPath = path.join(outDir, "browzzer.ico");
fs.writeFileSync(icoPath, buildMultiSizeIco([256, 128, 64, 48, 32, 16]));
console.log("Generated icon:", icoPath);
