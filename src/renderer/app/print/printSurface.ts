import { afterPaint } from '../../lib/afterPaint';

/** What still loads on its own inside a laid-out document: a placeholder skeleton or a diagram being drawn. */
const PENDING = '.ui-skeleton, .markdown-mermaid-loading';
const SETTLE_TIMEOUT_MS = 15_000;

/**
 * Resolves once `root` shows its final content: fonts loaded, no placeholder left, every image decoded, then two more
 * frames for the layout that follows. A surface that has not settled within the timeout fails the print instead of
 * printing placeholders.
 */
export async function settlePrintSurface(root: HTMLElement, timeoutMs = SETTLE_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  await document.fonts.ready;
  for (;;) {
    await afterPaint();
    const images = Array.from(root.querySelectorAll('img'));
    if (!root.querySelector(PENDING) && images.every((image) => image.complete)) {
      await Promise.all(images.map((image) => image.decode()));
      await afterPaint();
      return;
    }
    if (Date.now() > deadline) throw new Error('The visual report did not finish loading for print');
  }
}
