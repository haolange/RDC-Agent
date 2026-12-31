/** A wildcard alone does not grant GPU delegation. */
export function isGpuLeaseToolName(toolName: string): boolean {
  return toolName.trim() === 'gpu';
}

export function stripGpuLeaseToolsFromAllowlist(allowlist: readonly string[]): string[] {
  return allowlist.filter((entry) => !isGpuLeaseToolName(entry));
}
