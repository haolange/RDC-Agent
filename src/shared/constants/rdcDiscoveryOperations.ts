/** Operation names carried by policy decisions, execution results, and their presentation. */
export const RDC_DISCOVERY_OPERATIONS = {
  search: 'rdc_tool.tools.search',
  describe: 'rdc_tool.tools.describe',
  list: 'rdc_tool.tools.list',
} as const;

export const RDC_DISCOVERY_OPERATION_IDS = new Set<string>(Object.values(RDC_DISCOVERY_OPERATIONS));
