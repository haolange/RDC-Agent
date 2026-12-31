import { createRendererApi } from '@shared/renderer-api';
import { createDesktopTransport } from './desktopTransport';
import { installBrowserAppBridge } from './browserAppBridge/BrowserAppBridge';
import { getElectronApi } from './getElectronApi';

export { browserAppBridgeInstalled } from './browserAppBridge/BrowserAppBridge';

/**
 * Builds `window.electronAPI` once, before the app renders: on the desktop preload's `gpuIpc`, or on the Browser QA
 * bridge when the page is served by it.
 */
export function installRendererApi(): void {
  if (typeof window === 'undefined' || getElectronApi()) return;
  if (window.gpuIpc) {
    window.electronAPI = createRendererApi(window.gpuIpc.platform, createDesktopTransport(window.gpuIpc));
    return;
  }
  installBrowserAppBridge();
}
