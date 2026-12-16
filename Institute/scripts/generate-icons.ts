/**
 * Generates the PWA placeholder icons (public/icons/icon-{192,512}.png):
 * a deep-teal rounded square (brand-700, #0f766e — the --primary token)
 * with a white "IE" monogram drawn from rectangles. Zero dependencies —
 * the PNG encoder below writes RGBA chunks by hand.
 *
 * Run: npx tsx scripts/generate-icons.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

// --- minimal PNG encoder ----------------------------------------------------

const CRC_TABLE: number[] = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table.push(c >>> 0);
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    const byte = buf.readUInt8(i);
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
}

function encodePng(size: number, rgba: Buffer): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); // width
  ihdr.writeUInt32BE(size, 4); // height
  ihdr.writeUInt8(8, 8); // bit depth
  ihdr.writeUInt8(6, 9); // color type: RGBA
  ihdr.writeUInt8(0, 10); // compression
  ihdr.writeUInt8(0, 11); // filter
  ihdr.writeUInt8(0, 12); // interlace

  // Prefix every scanline with filter byte 0 (None).
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw.writeUInt8(0, y * (stride + 1));
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// --- drawing -----------------------------------------------------------------

type Rgb = readonly [number, number, number];

const TEAL: Rgb = [0x0f, 0x76, 0x6e]; // --primary (brand-700)
const WHITE: Rgb = [0xff, 0xff, 0xff];

type Rect = { x: number; y: number; w: number; h: number };

/** Coverage of the rounded-square background at pixel center (0..1, 2×2 supersampled). */
function roundedSquareCoverage(px: number, py: number, size: number, radius: number): number {
  let hits = 0;
  for (const [ox, oy] of [
    [0.25, 0.25],
    [0.75, 0.25],
    [0.25, 0.75],
    [0.75, 0.75],
  ] as const) {
    const x = px + ox;
    const y = py + oy;
    const cx = Math.min(Math.max(x, radius), size - radius);
    const cy = Math.min(Math.max(y, radius), size - radius);
    const dx = x - cx;
    const dy = y - cy;
    if (dx * dx + dy * dy <= radius * radius) hits++;
  }
  return hits / 4;
}

function inRects(x: number, y: number, rects: Rect[]): boolean {
  return rects.some(
    (r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h,
  );
}

function drawIcon(size: number): Buffer {
  const rgba = Buffer.alloc(size * size * 4);
  const radius = size * 0.22;

  // "IE" monogram from rectangles.
  const glyphHeight = size * 0.42;
  const strokeWidth = size * 0.085;
  const armLength = size * 0.17;
  const gap = size * 0.085;
  const totalWidth = strokeWidth + gap + strokeWidth + armLength;
  const x0 = (size - totalWidth) / 2;
  const y0 = (size - glyphHeight) / 2;
  const eX = x0 + strokeWidth + gap;

  const rects: Rect[] = [
    // I — vertical bar
    { x: x0, y: y0, w: strokeWidth, h: glyphHeight },
    // E — spine + three arms
    { x: eX, y: y0, w: strokeWidth, h: glyphHeight },
    { x: eX, y: y0, w: strokeWidth + armLength, h: strokeWidth },
    {
      x: eX,
      y: y0 + glyphHeight / 2 - strokeWidth / 2,
      w: strokeWidth + armLength * 0.8,
      h: strokeWidth,
    },
    {
      x: eX,
      y: y0 + glyphHeight - strokeWidth,
      w: strokeWidth + armLength,
      h: strokeWidth,
    },
  ];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const coverage = roundedSquareCoverage(x, y, size, radius);
      const offset = (y * size + x) * 4;
      if (coverage === 0) continue; // transparent corner

      const color = inRects(x + 0.5, y + 0.5, rects) ? WHITE : TEAL;
      rgba.writeUInt8(color[0], offset);
      rgba.writeUInt8(color[1], offset + 1);
      rgba.writeUInt8(color[2], offset + 2);
      rgba.writeUInt8(Math.round(coverage * 255), offset + 3);
    }
  }

  return rgba;
}

// --- main ---------------------------------------------------------------------

const outDir = join(import.meta.dirname, "..", "public", "icons");
mkdirSync(outDir, { recursive: true });

for (const size of [192, 512]) {
  const png = encodePng(size, drawIcon(size));
  const file = join(outDir, `icon-${size}.png`);
  writeFileSync(file, png);
  console.log(`wrote ${file} (${png.length} bytes)`);
}

// iOS home-screen icon (180×180 — linked via metadata.icons.apple in the
// root layout; iOS ignores the manifest icons).
{
  const size = 180;
  const png = encodePng(size, drawIcon(size));
  const file = join(outDir, "apple-touch-icon.png");
  writeFileSync(file, png);
  console.log(`wrote ${file} (${png.length} bytes)`);
}
