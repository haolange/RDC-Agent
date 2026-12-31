export function isBrowserAppSession(): boolean {
  return Boolean((window as Window & { __GPU_AGENT_BROWSER_APP_BRIDGE__?: true }).__GPU_AGENT_BROWSER_APP_BRIDGE__);
}
