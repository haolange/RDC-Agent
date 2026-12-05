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
import { snapshotTaskRequirement } from '../tasks/TaskExecutionRequirements';
import { createExecutionStatusTail } from './ExecutionStatusTail';
import { TurnHandle } from './TurnCoordinator';
import type { PlanTaskRequirement } from '../../sessions/run/planTaskRequirements';
import type { ClaimRecord } from '@shared/types/renderdocInvestigation';

let root = '';
let approved: PlanTaskRequirement[] = [];
let turn: TurnHandle;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'execution-status-'));
  approved = [];
  state.store = new FileTaskStore(root, { readApprovedRequirements: async () => approved });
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
function seedUnreviewedCausalClaim() {
  const { resolver, service } = createInvestigationHarness();
  state.service = service;
  const note = seedNote(resolver);
  writeDraft(service, 'world_state', baselineWorld('ws-a'));
  writeDraft(service, 'world_state', exclusiveWorld('ws-b'));
  writeDraft(service, 'world_state', baselineWorld('ws-c'));
  const hypothesis = writeDraft(service, 'claim', hypothesisClaim('ws-a'));
  writeDraft(service, 'evidence', evidenceOf('ws-c', note, 'ev-verify'));
  writeDraft(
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
  writeDraft(service, 'claim', {
    ...hypothesisClaim('ws-a', 'claim-causal'),
    claimKind: 'causal_conclusion',
    experimentId: 'exp-1',
    epistemic: 'derived',
    verification: 'replay_counterfactual',
  });
}

describe('approved execution status tail', () => {
  it('states the work in hand on the first request and again only when it changes', async () => {
    seedUnreviewedCausalClaim();
    const [task] = await registry().createTasks([
      { subject: 'Find the root cause', completionRequirements: [{ key: 'root_cause', kind: 'text' }] },
    ]);
    approved = [snapshotTaskRequirement(task!)];
    const execution = await startDirect(task!.id);
    const tail = createExecutionStatusTail({ sessionId: SESSION_ID, turnHandle: turn });

    const first = await tail();
    expect(first).toContain('<runtime_execution_status>');
    expect(first).toContain(`Tasks in progress: ${task!.id} Find the root cause.`);
    expect(first).toContain(`Approved deliverable keys not yet filled: ${task!.id} root_cause.`);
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
    expect(settled).toContain('Approved deliverable keys not yet filled: none.');
  });

  it('offers one checkpoint each time a direct Task crosses twice, then four times, its estimate', async () => {
    const [estimated, open] = await registry().createTasks([
      { subject: 'Measure the pass', estimatedToolCalls: 5 },
      { subject: 'Explore freely' },
    ]);
    await startDirect(estimated!.id);
    await startDirect(open!.id);
    const tail = createExecutionStatusTail({ sessionId: SESSION_ID, turnHandle: turn });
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
