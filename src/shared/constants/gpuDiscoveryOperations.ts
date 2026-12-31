/** Operation names carried by policy decisions, execution results, and their presentation. */
export const GPU_DISCOVERY_OPERATIONS = {
  search: 'gpu_tool.tools.search',
  describe: 'gpu_tool.tools.describe',
  list: 'gpu_tool.tools.list',
} as const;

export const GPU_DISCOVERY_OPERATION_IDS = new Set<string>(Object.values(GPU_DISCOVERY_OPERATIONS));
