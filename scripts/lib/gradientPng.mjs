// A real raster image for scripts that need one (the Markdown media path, a before/after pair to compare): a
// dark-to-accent gradient encoded as RGB PNG. The warm tone swaps the red and blue ramps, so the pair differs on
// every pixel and the difference reads at a glance.
import zlib from 'node:zlib';

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(type), data])));
  return Buffer.concat([length, Buffer.from(type), data, crc]);
}

/** @param {'cool' | 'warm'} tone */
export function gradientPng(width, height, tone = 'cool') {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = y * (width * 3 + 1) + 1 + x * 3;
      const muted = Math.round(20 + (x / width) * 40);
      const accent = Math.round(60 + (x / width) * 160);
      rows[offset] = tone === 'warm' ? accent : muted;
      rows[offset + 1] = Math.round(30 + (y / height) * 90);
      rows[offset + 2] = tone === 'warm' ? muted : accent;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
