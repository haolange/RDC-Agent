import { useLayoutEffect, useState, type RefObject } from 'react';
import { useDesktopShell } from '../../hooks/useDesktopShell';
import { useElectronApi } from '../../hooks/useElectronApi';
import { afterPaint } from '../../lib/afterPaint';
import { clippingAncestors, scrollportRect } from '../../lib/scrollportRect';

/** Why the last copy did not reach the clipboard: the block does not fit where it is shown, or the capture failed. */
export type BlockCopyFailure = { kind: 'too-large' } | { kind: 'failed'; reason?: unknown };

/**
 * Copies one block to the clipboard as the window draws it. The block scrolls into view and its own actions hide for
 * the capture, so the image holds the block and nothing laid over it. A block larger than the area it is shown in (the
 * scrolling panel, not the whole window) cannot be one capture: `fits` follows the layout so the action is unavailable
 * before anyone clicks it.
 */
export function useBlockImageCopy(target: RefObject<HTMLElement>) {
  const api = useElectronApi();
  const desktop = useDesktopShell();
  const available = desktop && Boolean(api);
  const [capturing, setCapturing] = useState(false);
  const [failure, setFailure] = useState<BlockCopyFailure | null>(null);
  const [fits, setFits] = useState(true);

  useLayoutEffect(() => {
    const element = target.current;
    if (!available || !element) return;
    const measure = () => {
      const area = scrollportRect(element);
      const rect = element.getBoundingClientRect();
      setFits(rect.width <= area.right - area.left && rect.height <= area.bottom - area.top);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const ancestor of clippingAncestors(element)) observer.observe(ancestor);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [available, target]);

  const copy = async (): Promise<boolean> => {
    const element = target.current;
    if (!api || !element) return false;
    setFailure(null);
    setCapturing(true);
    try {
      element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      await afterPaint();
      const rect = element.getBoundingClientRect();
      const area = scrollportRect(element);
      if (rect.top < area.top || rect.left < area.left || rect.bottom > area.bottom || rect.right > area.right) {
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

  return { available, fits, capturing, failure, copy };
}
