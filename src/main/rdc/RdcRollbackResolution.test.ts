import { beforeEach, expect, it, vi } from 'vitest';
import { completeRollbackRequest } from './RdcRollbackResolution';
import type { RdcExecutionReceipt } from './RdcExecutionReceipts';
import type { RdcOperationDefinition } from './RdcOperationCatalog';
import type { ToolExecutionContext } from '../agent-runtime/agent/AgentTool';

const state = vi.hoisted(() => ({ receipts: [] as unknown[] }));
vi.mock('./RdcExecutionReceipts', async (importActual) => ({
  ...(await importActual<typeof import('./RdcExecutionReceipts')>()),
  receiptsForReplay: () => state.receipts,
}));

const base = {
  namespace: 'shader',
  description: '',
  scope: 'replay',
  effects: ['shader_replacement'],
  path_inputs: [],
  prerequisites: [],
} as const;
const change = { ...base, name: 'rd.shader.edit_and_replace', evidence_kind: 'intervention' };
const revert = { ...base, name: 'rd.shader.restore_original', evidence_kind: 'rollback' };
const context = {
  rdcBinding: { definitions: [change, revert] as unknown as RdcOperationDefinition[], identity: { contextId: 'c' } },
} as unknown as ToolExecutionContext;

function intervention(experimentId: string, replacementId: string, completedAt: number): unknown {
  return {
    experimentId,
    operation: change.name,
    startedAt: completedAt - 1,
    completedAt,
    evidence: { kind: 'intervention', replacementId },
  } satisfies Partial<RdcExecutionReceipt>;
}

beforeEach(() => {
  state.receipts = [];
});

it('completes both ids from the only outstanding change and says so', () => {
  state.receipts = [intervention('exp-a', 'rep-1', 10)];
  const completed = completeRollbackRequest({ operation: revert.name, args: {} }, context);
  expect(completed.request).toMatchObject({ experimentId: 'exp-a', args: { replacement_id: 'rep-1' } });
  expect(completed.note).toMatch(/experimentId=exp-a, replacement_id=rep-1/);
});

it('completes only what is missing from what the caller gave', () => {
  state.receipts = [intervention('exp-a', 'rep-1', 10), intervention('exp-b', 'rep-2', 11)];
  const request: { operation: string; args: Record<string, unknown>; experimentId?: string } = {
    operation: revert.name,
    args: { replacement_id: 'rep-2' },
  };
  const completed = completeRollbackRequest(request, context);
  expect(completed.request.experimentId).toBe('exp-b');
});

it('lists every outstanding change when several fit', () => {
  state.receipts = [intervention('exp-a', 'rep-1', 10), intervention('exp-b', 'rep-2', 11)];
  expect(() => completeRollbackRequest({ operation: revert.name, args: {} }, context)).toThrow(
    /2 outstanding changes.*experimentId=exp-a replacement_id=rep-1; experimentId=exp-b replacement_id=rep-2/,
  );
});

it('leaves a complete request, a non-rollback and a request with nothing outstanding unchanged', () => {
  state.receipts = [intervention('exp-a', 'rep-1', 10)];
  const complete = { operation: revert.name, args: { replacement_id: 'x' }, experimentId: 'y' };
  expect(completeRollbackRequest(complete, context).request).toBe(complete);
  const other = { operation: change.name, args: {} };
  expect(completeRollbackRequest(other, context).request).toBe(other);
  state.receipts = [];
  const none = { operation: revert.name, args: {} };
  expect(completeRollbackRequest(none, context).request).toBe(none);
});
