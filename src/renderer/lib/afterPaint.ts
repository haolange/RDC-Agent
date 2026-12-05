/**
 * Resolves after `frames` animation frames: the layout and paint of a change made just before are on screen, so a
 * window capture or print taken then shows it.
 */
export function afterPaint(frames = 2): Promise<void> {
  return new Promise((resolve) => {
    const step = (left: number) => {
      if (left === 0) resolve();
      else requestAnimationFrame(() => step(left - 1));
    };
    step(frames);
  });
}
