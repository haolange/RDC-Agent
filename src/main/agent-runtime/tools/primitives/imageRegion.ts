import { nativeImage } from 'electron';
import { AppError } from '@shared/errors/appError';
import type { JsonSchema } from '../../core/types';

/** A rectangle in source pixels, origin top left. */
export interface ImageRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The JSON Schema both image readers declare for `region`. */
export const IMAGE_REGION_PARAMETER: JsonSchema = {
  type: 'object',
  description: 'Optional rectangle in the source pixels a read reports; origin is top left.',
  properties: {
    x: { type: 'integer', minimum: 0 },
    y: { type: 'integer', minimum: 0 },
    width: { type: 'integer', minimum: 1 },
    height: { type: 'integer', minimum: 1 },
  },
  required: ['x', 'y', 'width', 'height'],
  additionalProperties: false,
};

/** Crops a decoded image to a rectangle inside it and returns the crop as PNG with the source size. */
export function cropImageRegion(
  sourceBytes: Buffer,
  region: ImageRegion,
): { bytes: Buffer; source: { width: number; height: number }; region: ImageRegion } {
  const { x, y, width, height } = region;
  const image = nativeImage.createFromBuffer(sourceBytes);
  if (image.isEmpty()) throw new AppError('IMAGE_REGION_INVALID', 'source image could not be decoded.');
  const size = image.getSize();
  const inBounds =
    [x, y, width, height].every(Number.isSafeInteger) &&
    x >= 0 &&
    y >= 0 &&
    width >= 1 &&
    height >= 1 &&
    x + width <= size.width &&
    y + height <= size.height;
  if (!inBounds) {
    throw new AppError(
      'IMAGE_REGION_INVALID',
      `expected a positive pixel rectangle inside the ${size.width}x${size.height} source.`,
    );
  }
  const cropped = image.crop({ x, y, width, height });
  const croppedSize = cropped.getSize();
  if (cropped.isEmpty() || croppedSize.width !== width || croppedSize.height !== height) {
    throw new AppError('IMAGE_REGION_INVALID', 'region could not be decoded at the requested dimensions.');
  }
  return {
    bytes: cropped.toPNG(),
    source: { width: size.width, height: size.height },
    region: { x, y, width, height },
  };
}

/** The receipt part that places a crop in its source. */
export function imageRegionReceipt(
  sourceSha256: string,
  source: { width: number; height: number },
  region: ImageRegion,
): string {
  return ` · source sha256=${sourceSha256} · source size=${source.width}x${source.height} · region=${JSON.stringify(region)}`;
}
