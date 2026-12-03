import type { RefObject } from 'react';

/**
 * A focus target looked up when it is needed rather than when the dialog opened: the control that opened a dialog can
 * be replaced while it is open (a virtualized row remounts, a projection refresh redraws a list), and the selector
 * finds its successor so focus still returns to the same place.
 */
export function liveFocusTarget(selector: string): RefObject<HTMLElement> {
  return {
    get current() {
      return document.querySelector<HTMLElement>(selector);
    },
  };
}
