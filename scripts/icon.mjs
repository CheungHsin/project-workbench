import fs from 'node:fs/promises';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { projectRoot } from './env.mjs';

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const name = Buffer.from(type);
  const buffer = Buffer.alloc(12 + data.length);
  buffer.writeUInt32BE(data.length, 0);
  name.copy(buffer, 4);
  data.copy(buffer, 8);
  buffer.writeUInt32BE(crc32(Buffer.concat([name, data])), 8 + data.length);
  return buffer;
}
function rounded(x, y) {
  const dx = Math.max(0, Math.abs(x - 32) - 16);
  const dy = Math.max(0, Math.abs(y - 32) - 16);
  return dx * dx + dy * dy <= 256;
}
function lineDistance(x, y, ax, ay, bx, by) {
  const amount = Math.max(
    0,
    Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)),
  );
  return Math.hypot(x - ax - amount * (bx - ax), y - ay - amount * (by - ay));
}

/** 从代码绘制品牌图形并编码为 PNG/ICO，打包时无需图形软件。 */
export async function generateIcon() {
  const size = 256;
  const scanlines = Buffer.alloc((size * 4 + 1) * size);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const color = [0, 0, 0, 0];
      for (const ox of [0.25, 0.75])
        for (const oy of [0.25, 0.75]) {
          const x = (px + ox) / 4;
          const y = (py + oy) / 4;
          if (!rounded(x, y)) continue;
          let rgb = [244, 119, 66];
          const outer =
            (x >= 17 && x <= 32 && y >= 21 && y <= 44) ||
            (x >= 32 && (x - 32) ** 2 + (y - 32.5) ** 2 <= 11.5 ** 2);
          const inner =
            (x >= 25 && x <= 32 && y >= 28 && y <= 37) ||
            (x >= 32 && (x - 32) ** 2 + (y - 32.5) ** 2 <= 4.5 ** 2);
          if (outer && !inner) rgb = [255, 255, 255];
          if (lineDistance(x, y, 40, 16, 49, 22) < 1.8 || lineDistance(x, y, 49, 22, 40, 28) < 1.8)
            rgb = [255, 208, 183];
          for (let index = 0; index < 3; index++) color[index] += rgb[index] / 4;
          color[3] += 255 / 4;
        }
      const offset = py * (size * 4 + 1) + 1 + px * 4;
      for (let index = 0; index < 4; index++) scanlines[offset + index] = Math.round(color[index]);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(scanlines)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  const icoHeader = Buffer.alloc(22);
  icoHeader.writeUInt16LE(1, 2);
  icoHeader.writeUInt16LE(1, 4);
  icoHeader.writeUInt16LE(1, 10);
  icoHeader.writeUInt16LE(32, 12);
  icoHeader.writeUInt32LE(png.length, 14);
  icoHeader.writeUInt32LE(22, 18);
  await fs.mkdir(path.join(projectRoot, 'build'), { recursive: true });
  await fs.writeFile(path.join(projectRoot, 'build/icon.ico'), Buffer.concat([icoHeader, png]));
  await fs.writeFile(path.join(projectRoot, 'build/icon.png'), png);
}
