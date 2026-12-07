import { isBrowserAppSession } from '../platform/browserSession';

/**
 * Whether this renderer runs in the desktop window. Printing and capturing the window exist only there: Browser QA
 * refuses desktop-only channels, so actions built on them stay hidden instead of failing on use.
 */
export function useDesktopShell(): boolean {
  return Boolean(window.electronAPI) && !isBrowserAppSession();
}
