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
    raw[y * (stride + 1)] = 0; // filter none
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

/**
 * Renders the Browzzer squircle + compass-diamond emblem cleanly at arbitrary icon sizes.
 */
function renderBrowzzerIconPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const half = size / 2;
  const pad = size * 0.08;
  const radius = size * 0.26;
  const innerLimit = half - pad - radius;

  // Rounded violet -> indigo gradient squircle (#8b5cf6 -> #6366f1)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = Math.max(0, Math.abs(x + 0.5 - half) - innerLimit);
      const dy = Math.max(0, Math.abs(y + 0.5 - half) - innerLimit);
      const dist = Math.hypot(dx, dy) - radius;
      if (dist <= 0.75) {
        const cov = Math.min(1, Math.max(0, 0.75 - dist));
        const t = Math.min(1, Math.max(0, (x + y) / (size * 2)));
        const r = Math.round(139 + (99 - 139) * t);
        const g = Math.round(92 + (102 - 92) * t);
        const b = Math.round(246 + (241 - 246) * t);
        blendPixel(rgba, size, size, x, y, r, g, b, cov);
      }
    }
  }

  const ringR = size * 0.24;
  const strokeW = Math.max(1.3, size * 0.055);
  const rxDiamond = size * 0.105;
  const ryDiamond = size * 0.21;
  const coreR = size * 0.048;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const ux = x + 0.5 - half;
      const uy = y + 0.5 - half;

      // Crisp outer compass ring
      const dCircle = Math.abs(Math.hypot(ux, uy) - ringR);
      const ringCov = Math.min(1, Math.max(0, strokeW * 0.5 + 0.6 - dCircle));
      if (ringCov > 0) {
        blendPixel(rgba, size, size, x, y, 255, 255, 255, ringCov * 0.92);
      }

      // Precision compass diamond needle (|ux|/rx + |uy|/ry <= 1)
      const dNorm = (Math.abs(ux) / rxDiamond + Math.abs(uy) / ryDiamond - 1) * ((rxDiamond + ryDiamond) * 0.35);
      if (dNorm <= 0.75) {
        const dCov = Math.min(1, Math.max(0, 0.75 - dNorm));
        blendPixel(rgba, size, size, x, y, 255, 255, 255, dCov * 0.96);
      }

      // Center accent aperture dot
      const dCore = Math.hypot(ux, uy);
      if (dCore <= coreR + 0.7) {
        const cCov = Math.min(1, Math.max(0, coreR + 0.7 - dCore));
        blendPixel(rgba, size, size, x, y, 124, 96, 244, cCov);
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
fs.writeFileSync(icoPath, buildMultiSizeIco([256, 64, 48, 32, 16]));
console.log("Generated icon:", icoPath);
