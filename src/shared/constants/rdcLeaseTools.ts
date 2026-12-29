/** A wildcard alone does not grant RDC delegation. */
export function isRdcLeaseToolName(toolName: string): boolean {
  return toolName.trim() === 'rdc';
}

export function stripRdcLeaseToolsFromAllowlist(allowlist: readonly string[]): string[] {
  return allowlist.filter((entry) => !isRdcLeaseToolName(entry));
}
