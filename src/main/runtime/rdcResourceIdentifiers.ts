import { AppError } from '@shared/errors/appError';

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Check only structured references, leaving instructions, historical call records and unrelated names intact. */
export function assertCurrentRdcReferences(
  kind: 'agent' | 'skill' | 'hook' | 'policy',
  source: string,
  document: unknown,
  skillId?: string,
): void {
  const record = fields(document);
  const checkTools = (ids: unknown) => {
    for (const id of Array.isArray(ids) ? ids : [ids]) {
      if (typeof id !== 'string') continue;
      const key = id.trim().toLowerCase().replace(/[.-]/g, '_');
      if (
        key.startsWith('rd_') ||
        key.startsWith('rdc_tool_tools_') ||
        ['shell_rdc', 'rdc_probe', 'rdcprobe', 'capture_select', 'capture_restore', 'capture_recover'].includes(key)
      ) {
        const message = source + ' has an unsupported RDC rule "' + id + '". Use the rdc tool name.';
        if (kind === 'policy') throw new AppError('POLICY_INVALID', message);
        throw new Error(message);
      }
    }
  };
  const checkSkills = (ids: unknown) => {
    for (const id of Array.isArray(ids) ? ids : [ids]) {
      if (typeof id === 'string' && id.trim().toLowerCase() === 'rdc-tool-shell')
        throw new Error(source + ' references retired skill "' + id + '". Use rdc-operations.');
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
      checkSkills(skillId);
      checkTools(record['allowed-tools']);
      break;
    case 'agent':
      checkTools(record.tools);
      checkSkills(record.skills);
      if (Array.isArray(record.handoffs)) {
        for (const entry of record.handoffs) {
          const handoff = fields(entry);
          checkTools(handoff.requiredToolIds);
          checkSkills(handoff.requiredSkillIds);
        }
      }
  }
}
