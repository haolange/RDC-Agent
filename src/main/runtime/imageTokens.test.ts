import { describe, expect, it } from 'vitest';
import { MAX_IMAGE_TOKENS, estimateBase64ImageTokens, imageDimensionsFromBase64 } from './imageTokens';

/** A PNG signature and IHDR declaring the given size, followed by `padding` bytes standing in for pixel data. */
function pngBase64(width: number, height: number, padding = 0): string {
  const header = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return Buffer.concat([header, Buffer.alloc(padding, 0x5a)]).toString('base64');
}

/** A JPEG whose application segments push its frame header `metadataBytes` deep. */
function jpegBase64(width: number, height: number, metadataBytes: number): string {
  const segments: Buffer[] = [Buffer.from([0xff, 0xd8])];
  for (let left = metadataBytes; left > 0; left -= 60_000) {
    const length = Math.min(60_000, left);
    const segment = Buffer.alloc(length + 4, 0x20);
    segment.writeUInt16BE(0xffe1, 0);
    segment.writeUInt16BE(length + 2, 2);
    segments.push(segment);
  }
  const frame = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0, 0, 0, 0, 0x03]);
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  segments.push(frame, Buffer.alloc(16));
  return Buffer.concat(segments).toString('base64');
}

describe('image tokens', () => {
  it('counts an image by its pixels, not by how well it compresses', () => {
    // A flat screenshot and a noisy photo, measured against real providers: bytes said 256 and 2309.
    expect(estimateBase64ImageTokens('image/png', pngBase64(1536, 1024))).toBe(1536);
    expect(estimateBase64ImageTokens('image/png', pngBase64(1024, 768, 2_000_000))).toBe(768);
  });

  it('counts a large image, and one whose header cannot be read, at the cap', () => {
    expect(estimateBase64ImageTokens('image/png', pngBase64(3840, 2160))).toBe(MAX_IMAGE_TOKENS);
    expect(estimateBase64ImageTokens('image/png', Buffer.from('not an image').toString('base64'))).toBe(
      MAX_IMAGE_TOKENS,
    );
  });

  it('reads a JPEG whose frame header lies beyond the first part it decodes', () => {
    expect(imageDimensionsFromBase64('image/jpeg', jpegBase64(640, 480, 120_000))).toEqual({ width: 640, height: 480 });
  });
});
