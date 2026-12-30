#!/usr/bin/env node
/**
 * Zero-dependency PNG icon generator for Agent HUD · Muse Chrome Extension.
 * Generates real RGBA PNG files at 16x16, 48x48, and 128x128.
 */
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const iconsDir = resolve(__dirname, "../extension/icons");

// Precompute CRC32 table
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const radius = size * 0.22;
  const stroke = Math.max(1.3, size * 0.115);

  // Normalized coordinates for a stylized "M"
  const xL = size * 0.24;
  const xR = size * 0.76;
  const xM = size * 0.5;
  const yTop = size * 0.27;
  const yBot = size * 0.74;
  const yMid = size * 0.54;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cx = x + 0.5;
      const cy = y + 0.5;

      // Rounded rect SDF
      const half = size * 0.5 - 0.5;
      const qx = Math.abs(cx - size * 0.5) - (half - radius);
      const qy = Math.abs(cy - size * 0.5) - (half - radius);
      const sdf = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;

      if (sdf > 0.75) continue;
      const alphaBg = Math.max(0, Math.min(1, 0.75 - sdf));

      // Gradient background: deep slate-indigo to violet-blue
      const t = (cx + cy) / (2 * size);
      let r = Math.round(18 + 30 * t);
      let g = Math.round(22 + 24 * t);
      let b = Math.round(48 + 72 * t);

      // Subtle border highlight
      if (sdf > -Math.max(1.0, size * 0.04)) {
        r = Math.min(255, r + 40);
        g = Math.min(255, g + 55);
        b = Math.min(255, b + 80);
      }

      // Stylized "M" glyph distance
      const d1 = distToSegment(cx, cy, xL, yBot, xL, yTop);
      const d2 = distToSegment(cx, cy, xL, yTop, xM, yMid);
      const d3 = distToSegment(cx, cy, xM, yMid, xR, yTop);
      const d4 = distToSegment(cx, cy, xR, yTop, xR, yBot);
      const dGlyph = Math.min(d1, d2, d3, d4) - stroke * 0.5;

      if (dGlyph < 0.75) {
        const fg = Math.max(0, Math.min(1, 0.75 - dGlyph));
        // Cyan-to-lavender gradient on glyph
        const gt = cx / size;
        const fr = Math.round(96 + 115 * gt);
        const fgCol = Math.round(230 - 50 * gt);
        const fb = 255;
        r = Math.round(r * (1 - fg) + fr * fg);
        g = Math.round(g * (1 - fg) + fgCol * fg);
        b = Math.round(b * (1 - fg) + fb * fg);
      }

      // Small HUD status dot in top-right
      const dotX = size * 0.80;
      const dotY = size * 0.20;
      const dotR = Math.max(1.2, size * 0.075);
      const dDot = Math.hypot(cx - dotX, cy - dotY) - dotR;
      if (dDot < 0.75) {
        const df = Math.max(0, Math.min(1, 0.75 - dDot));
        r = Math.round(r * (1 - df) + 52 * df);
        g = Math.round(g * (1 - df) + 211 * df);
        b = Math.round(b * (1 - df) + 153 * df);
      }

      const idx = (y * size + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = Math.round(alphaBg * 255);
    }
  }

  return encodePng(size, size, rgba);
}

mkdirSync(iconsDir, { recursive: true });
for (const size of [16, 48, 128]) {
  const outPath = resolve(iconsDir, `icon-${size}.png`);
  writeFileSync(outPath, renderIcon(size));
  console.log(`Generated ${outPath} (${size}x${size})`);
}
