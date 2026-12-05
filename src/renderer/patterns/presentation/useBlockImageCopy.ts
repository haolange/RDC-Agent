import { useState, type RefObject } from 'react';
import { useDesktopShell } from '../../hooks/useDesktopShell';
import { useElectronApi } from '../../hooks/useElectronApi';
import { afterPaint } from '../../lib/afterPaint';

/** Why the last copy did not reach the clipboard: the block does not fit the window, or the capture failed. */
export type BlockCopyFailure = { kind: 'too-large' } | { kind: 'failed'; reason?: unknown };

/**
 * Copies one block to the clipboard as the window draws it. The block scrolls into view and its own actions hide for
 * the capture, so the image holds the block and nothing laid over it; a block larger than the window cannot be one
 * capture and says so instead.
 */
export function useBlockImageCopy(target: RefObject<HTMLElement>) {
  const api = useElectronApi();
  const desktop = useDesktopShell();
  const [capturing, setCapturing] = useState(false);
  const [failure, setFailure] = useState<BlockCopyFailure | null>(null);

  const copy = async (): Promise<boolean> => {
    const element = target.current;
    if (!api || !element) return false;
    setFailure(null);
    setCapturing(true);
    try {
      element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      await afterPaint();
      const rect = element.getBoundingClientRect();
      if (rect.top < 0 || rect.left < 0 || rect.bottom > window.innerHeight || rect.right > window.innerWidth) {
        setFailure({ kind: 'too-large' });
        return false;
      }
      const result = await api.appShell.copyRegionImage({
        x: Math.floor(rect.left),
        y: Math.floor(rect.top),
        width: Math.ceil(rect.width),
        height: Math.ceil(rect.height),
      });
      if (!result.success) setFailure({ kind: 'failed' });
      return result.success;
    } catch (reason) {
      setFailure({ kind: 'failed', reason });
      return false;
    } finally {
      setCapturing(false);
    }
  };

  return { available: desktop && Boolean(api), capturing, failure, copy };
}
