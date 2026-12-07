export type ImageCompareMode = 'slider' | 'side' | 'diff' | 'restored';

export interface ImageSize {
  width: number;
  height: number;
}

export const DIVIDER_STEP = 2;
export const DIVIDER_LARGE_STEP = 10;

const clampPosition = (position: number) => Math.min(100, Math.max(0, position));

/** The divider position a key moves to, or null when the key does not move it. */
export function dividerKeyPosition(position: number, key: string, shiftKey: boolean): number | null {
  const step = shiftKey ? DIVIDER_LARGE_STEP : DIVIDER_STEP;
  switch (key) {
    case 'ArrowLeft':
    case 'ArrowDown':
      return clampPosition(position - step);
    case 'ArrowRight':
    case 'ArrowUp':
      return clampPosition(position + step);
    case 'PageDown':
      return clampPosition(position - DIVIDER_LARGE_STEP);
    case 'PageUp':
      return clampPosition(position + DIVIDER_LARGE_STEP);
    case 'Home':
      return 0;
    case 'End':
      return 100;
    default:
      return null;
  }
}

/** A pointer's horizontal place inside the compared image, as a divider position. */
export function pointerDividerPosition(clientX: number, rect: { left: number; width: number }): number {
  if (rect.width <= 0) return 50;
  return clampPosition(((clientX - rect.left) / rect.width) * 100);
}

/**
 * Whether the two images can be wiped against each other: undefined until both have loaded, false when their pixel
 * sizes differ (a wipe would misalign every pixel), true otherwise.
 */
export function imageSizesMatch(before: ImageSize | undefined, after: ImageSize | undefined): boolean | undefined {
  if (!before || !after) return undefined;
  return before.width === after.width && before.height === after.height;
}

/** The modes this pair offers, slider first; the wipe drops out once the sizes are known to differ. */
export function availableCompareModes(options: {
  sizesMatch: boolean | undefined;
  hasDiff: boolean;
  hasRestored: boolean;
}): ImageCompareMode[] {
  const modes: ImageCompareMode[] = options.sizesMatch === false ? ['side'] : ['slider', 'side'];
  if (options.hasDiff) modes.push('diff');
  if (options.hasRestored) modes.push('restored');
  return modes;
}
