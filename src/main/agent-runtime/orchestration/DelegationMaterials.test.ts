import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({ service: undefined as unknown, resolver: undefined as unknown }));

vi.mock('electron', () => ({
  BrowserWindow: class {
    static getAllWindows() {
      return [];
    }
  },
  app: { getPath: () => process.env.TEMP ?? process.cwd(), getAppPath: () => process.cwd() },
}));
vi.mock('../../settings/settings-core/SettingsService', () => ({
  settingsService: {
    providerConnections: { get: () => undefined, list: () => [] },
    agentDefinitions: () => [],
  },
}));
vi.mock('../../settings/agent-manifests/AgentManifestService', () => {
  const profile = (id: string, skills: string[]) => ({
    id,
    enabled: true,
    instructions: id,
    tools: [],
    skills,
    mcpServers: [],
    handoffs: [],
    agents: [],
    reasoningLevel: 'medium',
    compiledRoute: { providerId: 'chatgpt-account', modelId: 'gpt-6-luna' },
  });
  return {
    agentManifestService: {
      getEffectiveProfiles: () => [profile('general', []), profile('verifier', ['skeptic-review'])],
    },
  };
});
vi.mock('../../investigation/InvestigationArtifactService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../investigation/InvestigationArtifactService')>()),
  get investigationArtifactService() {
    return harness.service;
  },
}));
vi.mock('../../sessions/artifacts/SessionArtifactResolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../sessions/artifacts/SessionArtifactResolver')>()),
  get sessionArtifactResolver() {
    return harness.resolver;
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
  sampleChallenge,
  seedNote,
  writeDraft,
} from '../../testing/investigationTestFixtures';
import { wireSubagentRunner } from '../../testing/subagentRunnerDoubles';
import { TaskRegistry } from '../tasks/TaskRegistry';
import { createSessionTaskStore } from '../tasks/sessionTaskStore';
import { createPolicyBudgetState, createSubagentBudgetState, type TurnHandle } from './TurnCoordinator';
import { admitDelegationSubjects, delegationAdmissionNotes } from './DelegationMaterials';
import { parseDelegationCapsule } from './delegationCapsule';
import type { ClaimRecord } from '@shared/types/renderdocInvestigation';

const delegatingTurn = (): TurnHandle =>
  ({
    runtimePlan: { profileDelegates: ['verifier'], accessCeiling: 'full' },
    registerProducer: () => () => undefined,
    subagentBudget: createSubagentBudgetState(),
    generation: 1,
    signal: new AbortController().signal,
    policyBudget: createPolicyBudgetState(),
    isLive: () => true,
    eventSink: { sessionId: SESSION_ID, onEvent: () => undefined },
  }) as unknown as TurnHandle;

const reviewRequest = (extra: Record<string, unknown> = {}) => ({
  goal: 'Review the causal conclusion',
  task: 'Review',
  scope: 'the named claim',
  acceptedFacts: [],
  hypotheses: [],
  challengeRefs: [],
  negativePaths: [],
  inputArtifactRefs: [],
  subjectIds: ['claim-causal'],
  requiredSkillIds: [],
  stopConditions: [],
  outputRequirements: 'Verdict per claim',
  budget: {},
  profile: 'verifier',
  ...extra,
});

/** A causal Claim on a recorded experiment, whose five signed receipts the fixture writes. */
async function seedCausalClaim() {
  const { resolver, service } = createInvestigationHarness();
  harness.service = service;
  harness.resolver = resolver;
  const note = seedNote(resolver);
  const baseline = await writeDraft(service, 'world_state', baselineWorld('ws-a'));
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
  const receipts = (await service.snapshot(SESSION_ID)).lookup().getExperiment('exp-1')!.executionEvidence!;
  return { resolver, receipts, baseline, service };
}

let userData = '';
const originalUserData = process.env.RDC_AGENT_USER_DATA;
beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-delegation-materials-'));
  process.env.RDC_AGENT_USER_DATA = userData;
});
afterEach(() => {
  if (originalUserData === undefined) delete process.env.RDC_AGENT_USER_DATA;
  else process.env.RDC_AGENT_USER_DATA = originalUserData;
  fs.rmSync(userData, { recursive: true, force: true });
});

describe('delegation by subject', () => {
  it('hands a review the open Challenges against its source Task to settle', async () => {
    const { service } = await seedCausalClaim();
    const claim = (await service.snapshot(SESSION_ID)).resolveRecordRef('claim-causal');
    const challenge = await writeDraft(service, 'challenge', sampleChallenge({ targetId: 'claim-causal' }));
    const registry = new TaskRegistry(createSessionTaskStore(SESSION_ID));
    const source = await registry.createTask('Conclude the cause');
    const review = await registry.createTask('Review the cause', {
      blockedBy: [source.id],
      executionRequirements: { mode: 'subagent', requiredSkillIds: [], independentOfTaskIds: [source.id] },
    });
    const execution = await registry.startExecution(source.id, {
      mode: 'direct',
      preparation: {
        sessionId: SESSION_ID,
        turnId: 'turn',
        runtimeFingerprint: 'a'.repeat(24),
        capsuleHash: 'b'.repeat(64),
        skills: [],
        inputArtifacts: [],
        selectedTurnCount: 0,
        requestsDomainCapability: false,
      },
    });
    await registry.settleExecution(execution.id, {
      status: 'completed',
      expectedGeneration: 1,
      result: {
        disposition: 'completed',
        summary: 'Concluded.',
        outputs: {},
        resultRef: claim.contentUri,
        resultHash: claim.contentHash.replace(/^sha256:/, ''),
      },
    });
    const capsule = await admitDelegationSubjects({
      ownerSessionId: SESSION_ID,
      taskId: review.id,
      capsule: parseDelegationCapsule(reviewRequest({ subjectIds: undefined })),
      targetProfile: 'verifier',
      projectRootPath: null,
    });
    expect(capsule.inputArtifactRefs).toContain(claim.contentUri);
    expect(capsule.challengeRefs).toEqual([challenge.contentUri]);
  });

  it("grants a review named only by its Claim ID with the experiment's five signed receipts", async () => {
    const { receipts } = await seedCausalClaim();
    let childInput = '';
    const runner = wireSubagentRunner({
      sendProfileMessage: async (_agent, content) => {
        childInput = content;
        return 'reviewed';
      },
      systemPromptForAgent: () => 'Verifier',
      getActiveTurn: () => delegatingTurn(),
    });
    const tool = runner.createSubagentTools('general', SESSION_ID)[0]!;
    await tool.execute('review-by-claim', reviewRequest());
    const phases = ['baseline', 'intervention', 'variant', 'rollback', 'restored'] as const;
    for (const phase of phases) expect(childInput).toContain(receipts[phase].uri);
  });

  it('refuses a review whose receipts are incomplete, naming the gap, before any execution exists', async () => {
    const { resolver, receipts } = await seedCausalClaim();
    fs.rmSync(resolver.resolve(SESSION_ID, receipts.variant.uri).absolutePath);
    const registry = new TaskRegistry(createSessionTaskStore(SESSION_ID));
    const task = await registry.createTask('Review the causal conclusion');
    const sendProfileMessage = vi.fn(async () => 'must not start');
    const runner = wireSubagentRunner({
      sendProfileMessage,
      systemPromptForAgent: () => 'Verifier',
      getActiveTurn: () => delegatingTurn(),
    });
    const tool = runner.createSubagentTools('general', SESSION_ID)[0]!;
    const refusal = tool.execute('review-incomplete', reviewRequest({ taskId: task.id }));
    await expect(refusal).rejects.toMatchObject({ code: 'DELEGATION_MATERIALS_MISSING' });
    await expect(refusal).rejects.toThrow(/claim-causal \(claim\): 五份签名回执/);
    expect(await registry.listExecutions(task.id)).toEqual([]);
    expect(sendProfileMessage).not.toHaveBeenCalled();
  });

  it("grants a subject named by its record's artifact ID", async () => {
    const { receipts, service } = await seedCausalClaim();
    const claimArtifactId = (await service.snapshot(SESSION_ID)).currentRecordVersion(
      'claim',
      'claim-causal',
    )!.artifactId;
    let childInput = '';
    const runner = wireSubagentRunner({
      sendProfileMessage: async (_agent, content) => {
        childInput = content;
        return 'reviewed';
      },
      systemPromptForAgent: () => 'Verifier',
      getActiveTurn: () => delegatingTurn(),
    });
    const tool = runner.createSubagentTools('general', SESSION_ID)[0]!;
    await tool.execute('review-by-artifact', reviewRequest({ subjectIds: [claimArtifactId] }));
    expect(childInput).toContain(receipts.restored.uri);
  });

  it('grants the artifact of a record that is no subject as an input and tells the parent', async () => {
    const { service, baseline } = await seedCausalClaim();
    const claimSet = await writeDraft(service, 'claim_set', { items: [hypothesisClaim('ws-a', 'claim-set-1')] });
    const capsule = await admitDelegationSubjects({
      ownerSessionId: SESSION_ID,
      taskId: '',
      capsule: parseDelegationCapsule(reviewRequest({ subjectIds: [claimSet.manifest.artifactId] })),
      targetProfile: 'verifier',
      projectRootPath: null,
    });
    expect(capsule.inputArtifactRefs).toContain(claimSet.contentUri);
    expect(delegationAdmissionNotes(capsule)).toEqual([
      expect.stringContaining(`${claimSet.manifest.artifactId} → ${claimSet.contentUri}`),
    ]);
    const world = await admitDelegationSubjects({
      ownerSessionId: SESSION_ID,
      taskId: '',
      capsule: parseDelegationCapsule(reviewRequest({ subjectIds: [baseline.manifest.artifactId] })),
      targetProfile: 'verifier',
      projectRootPath: null,
    });
    expect(world.inputArtifactRefs).toContain(baseline.contentUri);
  });

  it('grants the result of a Task subject that has no evidence deliverable', async () => {
    const { service } = await seedCausalClaim();
    const claimSet = await writeDraft(service, 'claim_set', { items: [hypothesisClaim('ws-a', 'claim-set-2')] });
    const registry = new TaskRegistry(createSessionTaskStore(SESSION_ID));
    const task = await registry.createTask('Collect claims');
    const execution = await registry.startExecution(task.id, { mode: 'direct' });
    await registry.settleExecution(execution.id, {
      status: 'completed',
      expectedGeneration: 1,
      result: {
        disposition: 'completed',
        summary: 'Collected.',
        outputs: {},
        resultRef: claimSet.contentUri,
        resultHash: claimSet.contentHash.replace(/^sha256:/, ''),
      },
    });
    const capsule = await admitDelegationSubjects({
      ownerSessionId: SESSION_ID,
      taskId: '',
      capsule: parseDelegationCapsule(reviewRequest({ subjectIds: [task.id] })),
      targetProfile: 'verifier',
      projectRootPath: null,
    });
    expect(capsule.inputArtifactRefs).toContain(claimSet.contentUri);
    expect(delegationAdmissionNotes(capsule)).toEqual([expect.stringContaining(`${task.id} → ${claimSet.contentUri}`)]);
  });

  it('refuses an ID carried by two current records, listing the content URI of each', async () => {
    const { resolver, service } = await seedCausalClaim();
    const note = seedNote(resolver);
    const claim = await writeDraft(service, 'claim', hypothesisClaim('ws-a', 'shared-id'));
    const evidence = await writeDraft(service, 'evidence', evidenceOf('ws-c', note, 'shared-id'));
    const refusal = admitDelegationSubjects({
      ownerSessionId: SESSION_ID,
      taskId: '',
      capsule: parseDelegationCapsule(reviewRequest({ subjectIds: ['shared-id'] })),
      targetProfile: 'verifier',
      projectRootPath: null,
    });
    await expect(refusal).rejects.toMatchObject({ code: 'DELEGATION_SUBJECT_UNRESOLVED' });
    await expect(refusal).rejects.toThrow(claim.contentUri);
    await expect(refusal).rejects.toThrow(evidence.contentUri);
  });

  it('refuses a review Task whose source Task has not settled, before any execution exists', async () => {
    await seedCausalClaim();
    const registry = new TaskRegistry(createSessionTaskStore(SESSION_ID));
    const source = await registry.createTask('Produce findings');
    const review = await registry.createTask('Review findings', {
      blockedBy: [source.id],
      completionRequirements: [{ key: 'review', kind: 'text' }],
      executionRequirements: { mode: 'subagent', requiredSkillIds: [], independentOfTaskIds: [source.id] },
    });
    const sendProfileMessage = vi.fn(async () => 'must not start');
    const runner = wireSubagentRunner({
      sendProfileMessage,
      systemPromptForAgent: () => 'Verifier',
      getActiveTurn: () => delegatingTurn(),
    });
    const tool = runner.createSubagentTools('general', SESSION_ID)[0]!;
    const refusal = tool.execute('review-unsettled', reviewRequest({ taskId: review.id }));
    await expect(refusal).rejects.toMatchObject({ code: 'DELEGATION_MATERIALS_MISSING' });
    await expect(refusal).rejects.toThrow(`no review was started; Task ${review.id} reviews ${source.id}`);
    expect(await registry.listExecutions(review.id)).toEqual([]);
    expect(sendProfileMessage).not.toHaveBeenCalled();
  });
});
