/**
 * What a session's permission decisions left on disk, for the session profile: the approval cards of the conversation
 * and of its delegated children, and why a refused call was refused. Returns ids, tool names, codes and enum values;
 * a card's reason, answer, arguments and host never leave this module.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const nonBlank = z.string().min(1);

const approvalSchema = z.object({
  approvalId: nonBlank,
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled']),
  risk: z.string().optional(),
  reviewer: z.string().optional(),
  reviewMethod: z.enum(['rule', 'model']).optional(),
  verdict: z.enum(['allow', 'deny', 'undecidable']).optional(),
  failedChecks: z.array(z.string()).optional(),
  escalatedFrom: z.unknown().optional(),
  sessionHost: z.string().optional(),
  errorCode: z.string().optional(),
});
const blockSchema = z
  .object({
    id: nonBlank,
    toolCalls: z.array(z.object({ id: nonBlank, toolName: z.string(), approval: approvalSchema.optional() })),
  })
  .passthrough();
const traceSchema = z.object({ blocks: z.array(blockSchema) }).passthrough();
const conversationLineSchema = z.union([
  z.object({
    op: z.literal('delta'),
    id: nonBlank,
    patch: z.object({ workTrace: traceSchema.nullish() }).passthrough(),
    traceBlocks: z.object({ blockIds: z.array(nonBlank), changedBlocks: z.array(blockSchema) }).optional(),
    updatedAt: z.number(),
  }),
  z.object({
    op: z.undefined().optional(),
    id: nonBlank,
    createdAt: z.number(),
    updatedAt: z.number().optional(),
    workTrace: traceSchema.nullish(),
  }),
]);
const journalLineSchema = z.union([
  z.object({ kind: z.enum(['start', 'header']), header: z.object({ profile: z.string(), childSessionId: nonBlank }) }),
  z.object({ kind: z.literal('shape'), id: nonBlank, block: blockSchema }),
  z.object({ kind: z.literal('text') }),
]);

/** Every line of a journal, checked; a torn last line without its newline is one the app also ignores. */
function readLines(file, schema) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const tail = lines.pop();
  if (tail?.trim() && isJson(tail)) lines.push(tail);
  return lines.flatMap((line, index) => {
    if (!line.trim()) return [];
    let value;
    try {
      value = JSON.parse(line);
    } catch (error) {
      throw new Error(`Malformed JSON at ${file}:${index + 1}: ${error.message}`, { cause: error });
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success)
      throw new Error(`Malformed line at ${file}:${index + 1}: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
    return [parsed.data];
  });
}

function isJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Each message's blocks as the conversation store rebuilds them: whole messages, then deltas and block patches. */
function conversationBlocks(sessionDir) {
  const file = path.join(sessionDir, 'conversation.jsonl');
  if (!fs.existsSync(file)) return [];
  const messages = new Map();
  for (const record of readLines(file, conversationLineSchema)) {
    const existing = messages.get(record.id);
    if (record.op === 'delta') {
      if (!existing) continue;
      if ('workTrace' in record.patch) existing.blocks = record.patch.workTrace?.blocks ?? [];
      if (record.traceBlocks) {
        const byId = new Map(existing.blocks.map((block) => [block.id, block]));
        for (const block of record.traceBlocks.changedBlocks) byId.set(block.id, block);
        existing.blocks = record.traceBlocks.blockIds.flatMap((id) => byId.get(id) ?? []);
      }
      existing.updatedAt = record.updatedAt;
      continue;
    }
    const updatedAt = record.updatedAt ?? record.createdAt;
    if (!existing || updatedAt >= existing.updatedAt)
      messages.set(record.id, { updatedAt, blocks: record.workTrace?.blocks ?? [] });
  }
  return [...messages.values()].flatMap((message) => message.blocks);
}

/** Every delegated child of the session: its session id, its profile and its blocks' latest shapes. */
export function readDelegatedChildren(sessionDir) {
  const root = path.join(sessionDir, 'delegations');
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .filter((name) => name.endsWith('.jsonl'))
    .sort()
    .flatMap((name) => {
      const shapes = new Map();
      let header = null;
      for (const line of readLines(path.join(root, name), journalLineSchema)) {
        if (line.kind === 'shape') shapes.set(line.id, line.block);
        else if (line.kind !== 'text') header = line.header;
      }
      return header
        ? [{ childSessionId: header.childSessionId, profile: header.profile, blocks: [...shapes.values()] }]
        : [];
    });
}

/** Why a card appeared, from the fields the host stamps on it. */
function cardMechanism(approval) {
  if (approval.escalatedFrom) return 'escalated-to-user';
  if (approval.reviewer === 'auto_review') return `auto-review-${approval.reviewMethod ?? 'unknown'}`;
  return approval.sessionHost ? 'network-host' : 'user';
}

/** Every approval card once. A child's card is also mirrored in its parent's trace, so the child's own record wins. */
export function readApprovals(sessionDir, children) {
  const cards = new Map();
  const collect = (blocks, scope) => {
    for (const { toolCalls } of blocks)
      for (const { id, toolName, approval } of toolCalls)
        if (approval && !cards.has(approval.approvalId))
          cards.set(approval.approvalId, {
            scope,
            callId: id,
            tool: toolName,
            mechanism: cardMechanism(approval),
            status: approval.status,
            risk: approval.risk ?? null,
            verdict: approval.verdict ?? null,
            failedChecks: approval.failedChecks ?? [],
            errorCode: approval.errorCode ?? null,
          });
  };
  for (const child of children) collect(child.blocks, child.profile);
  collect(conversationBlocks(sessionDir), 'root');
  return [...cards.values()];
}

/** A code at the very start of a result's text, as `CODE: message`. */
const LEADING_CODE = /^([A-Z][A-Z0-9]*_[A-Z0-9_]{1,125}):/u;

/** Refusals the host words without a code of their own; the names are this report's. */
const WORDED_REFUSALS = [
  [/^(?:TOOL_PERMISSION_DENIED: )?User denied this tool call/u, 'USER_DENIED'],
  [/^Policy denied tool "/u, 'TOOL_NOT_ALLOWED'],
  [/is outside the allowed-tools set declared by the active skill/u, 'SKILL_TOOL_DENIED'],
  [/^During approved Mission execution General orchestrates only/u, 'ORCHESTRATOR_REPLAY_DENIED'],
  [/^Approval required for tool "/u, 'APPROVAL_REQUIRED'],
  [/^Tool call cancelled before execution/u, 'TOOL_CANCELLED'],
];

const REFUSAL_MECHANISMS = {
  policy: ['TOOL_NOT_ALLOWED', 'SKILL_TOOL_DENIED', 'POLICY_DENIED', 'HOOK_DENIED', 'SUBAGENT_DELEGATE_DENIED'],
  'access-ceiling': ['ACCESS_CEILING_DENIED'],
  'host-rule': [
    'TOOL_PERMISSION_DENIED',
    'RDC_EXECUTION_DENIED',
    'RDC_PERMISSION_UNREGISTERED',
    'PERMISSION_CONSTRAINTS_MISSING',
    'PERMISSION_ADMISSION_STALE',
    'FILE_WRITE_PROTECTED',
  ],
  'auto-review': ['AUTO_REVIEW_DENIED'],
  user: ['USER_DENIED', 'APPROVAL_REQUIRED'],
  budget: ['POLICY_LIMIT_EXCEEDED', 'SUBAGENT_BUDGET'],
  capture: ['ORCHESTRATOR_REPLAY_DENIED', 'RDC_CONTEXT_QUARANTINED', 'RDC_RESTORE_UNCONFIRMED'],
};
const MECHANISM_OF = new Map(
  Object.entries(REFUSAL_MECHANISMS).flatMap(([mechanism, codes]) => codes.map((code) => [code, mechanism])),
);

const textOf = (result) =>
  result.content
    .filter((block) => block.type === 'text')
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .join('\n');

/** The worded refusal, the tool's own `details.code`, a `CODE:` prefix of the text, else UNCODED. */
export function failureCode(result) {
  const text = textOf(result);
  const worded = WORDED_REFUSALS.find(([pattern]) => pattern.test(text))?.[1];
  if (worded) return worded;
  const code = result.details?.code;
  if (typeof code === 'string' && code) return code;
  return LEADING_CODE.exec(text)?.[1] ?? 'UNCODED';
}

/** The mechanism that refused a call before it ran, with the host checks it named; null when the tool itself failed. */
export function refusalOf(result) {
  const code = failureCode(result);
  const mechanism = MECHANISM_OF.get(code) ?? (code.startsWith('PERMISSION_REVIEW_') ? 'auto-review' : null);
  if (!mechanism) return null;
  const checks = Array.isArray(result.details?.failedChecks) ? result.details.failedChecks : [];
  return {
    mechanism,
    code,
    failedChecks: checks.flatMap((item) => (typeof item?.check === 'string' ? [item.check] : [])),
  };
}
