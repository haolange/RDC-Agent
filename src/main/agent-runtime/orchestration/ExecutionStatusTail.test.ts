import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ store: undefined as unknown, service: undefined as unknown }));
vi.mock('../tasks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tasks')>()),
  taskStoreForExecutionScope: () => state.store,
}));
vi.mock('../../investigation/InvestigationArtifactService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../investigation/InvestigationArtifactService')>()),
  get investigationArtifactService() {
    return state.service;
  },
}));

import {
  SESSION_ID,
  baselineWorld,
  createInvestigationHarness,
  evidenceOf,
  exclusiveWorld,
  hypothesisClaim,
  recordedExperiment,
  seedNote,
  writeDraft,
} from '../../testing/investigationTestFixtures';
import { FileTaskStore, TaskRegistry } from '../tasks';
import { deriveChildPolicyBudget } from './DelegationBudget';
import { createExecutionStatusTail, withToolBudget } from './ExecutionStatusTail';
import { createPolicyBudgetState, TurnHandle } from './TurnCoordinator';
import type { ClaimRecord } from '@shared/types/renderdocInvestigation';

let root = '';
let turn: TurnHandle;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'execution-status-'));
  state.store = new FileTaskStore(root);
  state.service = createInvestigationHarness().service;
  turn = new TurnHandle({ sessionKey: SESSION_ID, turnId: 'approved-turn', generation: 1 });
});
afterEach(async () => {
  turn.close();
  await rm(root, { recursive: true, force: true });
});

const registry = () => new TaskRegistry(state.store as FileTaskStore);
const startDirect = (taskId: string) =>
  registry().startExecution(taskId, {
    mode: 'direct',
    frozenPlanRef: `turn:${turn.turnId}:generation:${turn.generation}`,
    budget: { toolCalls: turn.policyBudget.toolCalls },
  });

/** A causal conclusion on a recorded experiment that no Verifier review has read. */
async function seedUnreviewedCausalClaim() {
  const { resolver, service } = createInvestigationHarness();
  state.service = service;
  const note = seedNote(resolver);
  await writeDraft(service, 'world_state', baselineWorld('ws-a'));
  await writeDraft(service, 'world_state', exclusiveWorld('ws-b'));
  await writeDraft(service, 'world_state', baselineWorld('ws-c'));
  const hypothesis = await writeDraft(service, 'claim', hypothesisClaim('ws-a'));
  await writeDraft(service, 'evidence', evidenceOf('ws-c', note, 'ev-verify'));
  await writeDraft(
    service,
    'experiment',
    recordedExperiment({
      hypothesisClaimId: (hypothesis.record as ClaimRecord).claimId,
      baselineWorldStateId: 'ws-a',
      variantWorldStateId: 'ws-b',
      restoredWorldStateId: 'ws-c',
      verifyEvidenceIds: ['ev-verify'],
    }),
  );
  await writeDraft(service, 'claim', {
    ...hypothesisClaim('ws-a', 'claim-causal'),
    claimKind: 'causal_conclusion',
    experimentId: 'exp-1',
    epistemic: 'derived',
    verification: 'replay_counterfactual',
  });
}

describe('approved execution status tail', () => {
  it('states the work in hand on the first request and again only when it changes', async () => {
    await seedUnreviewedCausalClaim();
    turn.requiredOutputs = [{ key: 'root_cause', kind: 'text' }];
    const [task] = await registry().createTasks([{ subject: 'Find the root cause' }]);
    const execution = await startDirect(task!.id);
    const tail = createExecutionStatusTail({
      sessionId: SESSION_ID,
      turnHandle: turn,
      independentReviewProfileId: 'verifier',
    });

    const first = await tail();
    expect(first).toContain('<runtime_execution_status>');
    expect(first).toContain(`Tasks in progress: ${task!.id} Find the root cause.`);
    expect(first).toContain('Required outputs not yet filled: root_cause.');
    expect(first).toContain('no completed Verifier review has read in their current version: 1.');
    expect(first).toContain('Open Challenges: 0.');
    expect(first).not.toContain('Capture:');
    expect(await tail()).toBeUndefined();

    await registry().settleExecution(execution.id, {
      expectedGeneration: execution.generation,
      status: 'completed',
      result: { disposition: 'completed', summary: 'Found.', outputs: { root_cause: 'Half-precision overflow.' } },
    });
    const settled = await tail();
    expect(settled).toContain('Tasks in progress: none.');
    expect(settled).toContain('Required outputs not yet filled: none.');
  });

  it('offers one checkpoint each time a direct Task crosses twice, then four times, its estimate', async () => {
    const [estimated, open] = await registry().createTasks([
      { subject: 'Measure the pass', estimatedToolCalls: 5 },
      { subject: 'Explore freely' },
    ]);
    await startDirect(estimated!.id);
    await startDirect(open!.id);
    const tail = createExecutionStatusTail({
      sessionId: SESSION_ID,
      turnHandle: turn,
      independentReviewProfileId: 'verifier',
    });
    const at = async (toolCalls: number) => {
      turn.policyBudget.toolCalls = toolCalls;
      return (await tail()) ?? '';
    };

    expect(await at(9)).not.toContain('<runtime_task_checkpoint');
    const twice = await at(10);
    expect(twice).toContain(`<runtime_task_checkpoint task="${estimated!.id}" tool_calls="10" estimate="5">`);
    expect(twice).toContain('2× its estimate of 5');
    expect(await at(11)).not.toContain('<runtime_task_checkpoint');
    expect(await at(20)).toContain('4× its estimate of 5');
    expect(await at(39)).not.toContain('<runtime_task_checkpoint');
    expect(twice).not.toContain(`task="${open!.id}"`);
  });
});

describe('tool-call balance in the request tail', () => {
  const ledger = (maxToolCalls: number) =>
    createPolicyBudgetState({ maxToolCalls, maxSubagents: 1, maxChildDepth: 2, maxWallTimeMs: 60_000 });

  it('stays silent until five calls are left, then says to save findings and finally to answer', async () => {
    const budget = ledger(20);
    const tail = withToolBudget(budget);
    budget.toolCalls = 14;
    expect(await tail()).toBeUndefined();
    budget.toolCalls = 15;
    expect(await tail()).toMatch(
      /<runtime_tool_budget remaining="5" limit="20">\nFew tool calls are left\. Save findings/u,
    );
    budget.toolCalls = 20;
    expect(await tail()).toContain('Every tool call is used. Give the result now');
  });

  it('tells a child about the ancestor that runs out first, after its execution status', async () => {
    const parent = ledger(30);
    const child = deriveChildPolicyBudget(parent, { maxToolCalls: 12 });
    const tail = withToolBudget(child, async () => 'execution status');
    expect(await tail()).toBe('execution status');
    parent.toolCalls = 28;
    expect(await tail()).toMatch(/^execution status\n\n<runtime_tool_budget remaining="2" limit="30">/u);
  });
});
