/**
 * How many tokens an image occupies in a model request. Providers bill an image by its resolution (tiles, patches or
 * a fixed tier), never by its encoded size: a flat 8 KB screenshot and a noisy 2 MB photo of similar dimensions cost
 * about the same. The estimate is therefore one token per 32×32 patch of pixels, capped where providers downscale
 * large images. What is left of a model's own rule is absorbed when the composition is scaled to the provider's
 * reported input.
 */
import { detectImageMagicMime, readImageDimensions } from './attachmentClassify';

export interface ImageDimensions {
  width: number;
  height: number;
}

const PATCH_PX = 32;
/** The most an image is counted as: providers downscale larger images before billing them. */
export const MAX_IMAGE_TOKENS = 1536;
/** Base64 characters that cover the header of every supported format; a JPEG whose frame header lies deeper is decoded whole. */
const HEADER_BASE64_CHARS = 64 * 1024;

/** An image whose dimensions cannot be read is counted at the cap, the most any image is counted as. */
export function estimateImageTokens(dimensions: ImageDimensions | null): number {
  if (!dimensions) return MAX_IMAGE_TOKENS;
  const patches = Math.ceil(dimensions.width / PATCH_PX) * Math.ceil(dimensions.height / PATCH_PX);
  return Math.max(1, Math.min(MAX_IMAGE_TOKENS, patches));
}

function readDimensions(declaredMime: string, bytes: Buffer): ImageDimensions | null {
  return readImageDimensions(detectImageMagicMime(bytes) ?? declaredMime, bytes);
}

/** The dimensions of a base64-encoded image, read from its header; null when the header cannot be read. */
export function imageDimensionsFromBase64(mimeType: string, base64: string): ImageDimensions | null {
  const fromHeader = readDimensions(mimeType, Buffer.from(base64.slice(0, HEADER_BASE64_CHARS), 'base64'));
  if (fromHeader || base64.length <= HEADER_BASE64_CHARS) return fromHeader;
  return readDimensions(mimeType, Buffer.from(base64, 'base64'));
}

export function estimateBase64ImageTokens(mimeType: string, base64: string): number {
  return estimateImageTokens(imageDimensionsFromBase64(mimeType, base64));
}
