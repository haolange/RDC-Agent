import { AppError } from '@shared/errors/appError';

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** A GPU Tool operation (`<namespace>.<action>`). Agent tool ids carry no dot; an MCP tool name may. */
const isGpuOperation = (id: string): boolean => /^(?!mcp__)[a-z_]+\.[a-z0-9_.]+$/i.test(id.trim());

/**
 * A resource that restricts or grants tools names agent tools. An operation name there would match nothing, so the
 * rule it was meant to state would silently not apply. Checks structured references only, never instructions.
 */
export function rejectGpuOperationReferences(
  kind: 'agent' | 'skill' | 'hook' | 'policy',
  source: string,
  document: unknown,
): void {
  const record = fields(document);
  const checkTools = (ids: unknown) => {
    for (const id of Array.isArray(ids) ? ids : [ids]) {
      if (typeof id !== 'string' || !isGpuOperation(id)) continue;
      const message = `${source} names the GPU Tool operation "${id}" where an agent tool is expected. Use the gpu tool.`;
      if (kind === 'policy') throw new AppError('POLICY_INVALID', message);
      throw new Error(message);
    }
  };

  switch (kind) {
    case 'policy':
      checkTools(record.deniedTools);
      checkTools(Object.keys(fields(record.approvalFloorByTool)));
      break;
    case 'hook':
      checkTools(fields(record.matcher).tools);
      break;
    case 'skill':
      checkTools(record['allowed-tools']);
      break;
    case 'agent':
      checkTools(record.tools);
      if (Array.isArray(record.handoffs)) {
        for (const entry of record.handoffs) checkTools(fields(entry).requiredToolIds);
      }
  }
}
