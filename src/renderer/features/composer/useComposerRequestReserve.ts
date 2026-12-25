import { useLayoutEffect, useState } from 'react';

/** The frame transitions from the last measured request height to its natural input height on dismissal. */
export function useComposerRequestReserve(requestShell: HTMLElement | null): number {
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    if (!requestShell) {
      setHeight(0);
      return undefined;
    }
    const measure = () => setHeight(Math.round(requestShell.getBoundingClientRect().height));
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(requestShell);
    return () => observer.disconnect();
  }, [requestShell]);
  return height;
}
