import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { SessionArtifactError } from '../../sessions/artifacts/sessionArtifactContract';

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
vi.mock('../../settings/agent-manifests/AgentManifestService', () => ({
  agentManifestService: {
    getEffectiveProfiles: () => [
      {
        id: 'general',
        enabled: true,
        instructions: 'Review',
        tools: [],
        skills: [],
        mcpServers: [],
        handoffs: [],
        agents: ['general'],
        reasoningLevel: 'medium',
        compiledRoute: { providerId: 'chatgpt-account', modelId: 'gpt-6-luna' },
      },
    ],
  },
}));

import { TaskRegistry } from '../tasks/TaskRegistry';
import { createSessionTaskStore } from '../tasks/sessionTaskStore';
import { projectWorkspaceStore, sessionRecordStore } from '../../sessions/store/sessionStores';
import { sessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';
import {
  delegatedArtifactReferences,
  grantDelegatedOutput,
  resolveDelegatedArtifactRead,
} from '../../sessions/artifacts/DelegatedArtifactAccess';
import { InvestigationSnapshot } from '../../investigation/InvestigationSnapshot';
import { REVIEW_CLOSURE_MAX_ADDED_REFS } from '../../investigation/reviewEvidenceClosure';
import { wireSubagentRunner } from '../../testing/subagentRunnerDoubles';
import { readArtifactPage } from '../../testing/readArtifactPage';
import { createPolicyBudgetState, createSubagentBudgetState, type TurnHandle } from './TurnCoordinator';
import { createBackgroundSubagentService } from './BackgroundSubagentService';
import type { AgentProfileTurnOptions } from './orchestratorTypes';
import type { DelegationCapsule } from './delegationCapsule';

/** The live turn a `subagent` call runs inside; its frozen plan carries delegates and ceiling. */
const delegatingTurn = (): TurnHandle =>
  ({
    runtimePlan: { profileDelegates: [], accessCeiling: 'full' },
    registerProducer: () => () => undefined,
    subagentBudget: createSubagentBudgetState(),
    generation: 1,
    signal: new AbortController().signal,
    policyBudget: createPolicyBudgetState(),
    isLive: () => true,
  }) as unknown as TurnHandle;

it.each(['wait', 'background'] as const)(
  'returns the exact missing delegation source to the parent in %s mode',
  async (mode) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-missing-source-'));
    const originalUserData = process.env.RDC_AGENT_USER_DATA;
    process.env.RDC_AGENT_USER_DATA = root;
    try {
      const projectRoot = path.join(root, 'project');
      fs.mkdirSync(projectRoot);
      const project = await projectWorkspaceStore.createProject(projectRoot);
      const sessionId = sessionRecordStore.createSession(project.projectId).sessionId;
      const source = sessionArtifactResolver.write(sessionId, 'session://tool-outputs/source.json', '{"value":1}');
      const missing = 'session://tool-outputs/missing.json';
      const sendProfileMessage = vi.fn(async () => 'must not start');
      const runner = wireSubagentRunner({
        sendProfileMessage,
        systemPromptForAgent: () => 'Review',
        getActiveTurn: () => delegatingTurn(),
      });
      const background = createBackgroundSubagentService(runner);
      runner.setBackgroundStarter((input) => background.start(input));
      const registry = new TaskRegistry(createSessionTaskStore(sessionId));
      const task = await registry.createTask('Review source');
      const tool = runner.createSubagentTools('general', sessionId)[0]!;
      const request = {
        goal: 'Review source',
        task: 'Review',
        scope: 'fixture',
        acceptedFacts: [
          { statement: 'A source is available.', sourceRefs: [source.uri], qualification: 'Unverified.' },
        ],
        hypotheses: [],
        challengeRefs: [],
        negativePaths: [],
        inputArtifactRefs: [source.uri, missing],
        requiredSkillIds: [],
        stopConditions: [],
        outputRequirements: 'Review',
        budget: {},
        taskId: task.id,
        profile: 'general',
        mode,
      };
      const response = await tool.execute(`missing-${mode}`, request);
      let result;
      if (mode === 'background') {
        const executionId = (response.details as { executionId: string }).executionId;
        await background.join(executionId);
        result = (await background.query(sessionId, executionId))!.result;
        const read = background.createTools('general', sessionId).find((item) => item.name === 'background_result')!;
        const delivered = await read.execute('read-background-result', { executionId });
        expect(JSON.parse((delivered.content[0] as { text: string }).text).result).toMatchObject({
          error: 'ARTIFACT_NOT_FOUND',
          summary: `ARTIFACT_NOT_FOUND: ${missing}`,
        });
      } else {
        expect(response.isError).toBe(true);
        expect(response.details).toMatchObject({ code: 'ARTIFACT_NOT_FOUND' });
        result = JSON.parse((response.content[0] as { text: string }).text).result;
      }
      expect(result).toMatchObject({
        disposition: 'blocked',
        error: 'ARTIFACT_NOT_FOUND',
        summary: `ARTIFACT_NOT_FOUND: ${missing}`,
      });
      expect(sendProfileMessage).not.toHaveBeenCalled();
    } finally {
      if (originalUserData === undefined) delete process.env.RDC_AGENT_USER_DATA;
      else process.env.RDC_AGENT_USER_DATA = originalUserData;
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

it('returns a tool image cited without its read to the parent with the way to correct it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-unreceipted-image-'));
  const originalUserData = process.env.RDC_AGENT_USER_DATA;
  process.env.RDC_AGENT_USER_DATA = root;
  try {
    const projectRoot = path.join(root, 'project');
    fs.mkdirSync(projectRoot);
    const project = await projectWorkspaceStore.createProject(projectRoot);
    const sessionId = sessionRecordStore.createSession(project.projectId).sessionId;
    const image = `session://tool-outputs/image-${'a'.repeat(64)}.png`;
    const sendProfileMessage = vi.fn(async () => 'must not start');
    const runner = wireSubagentRunner({
      sendProfileMessage,
      systemPromptForAgent: () => 'Review',
      getActiveTurn: () => delegatingTurn(),
    });
    const tool = runner.createSubagentTools('general', sessionId)[0]!;
    const response = await tool.execute('unreceipted-image', {
      goal: 'Check the crop',
      task: 'Review',
      scope: 'fixture',
      acceptedFacts: [],
      hypotheses: [],
      challengeRefs: [],
      negativePaths: [],
      inputArtifactRefs: [image],
      requiredSkillIds: [],
      stopConditions: [],
      outputRequirements: 'Review',
      budget: {},
      profile: 'general',
      mode: 'wait',
    });
    expect(response.isError).toBe(true);
    expect(response.details).toMatchObject({ code: 'ARTIFACT_IMAGE_RECEIPT_MISSING' });
    expect(JSON.parse((response.content[0] as { text: string }).text).result).toMatchObject({
      error: 'ARTIFACT_IMAGE_RECEIPT_MISSING',
      summary: expect.stringContaining("Cite the read's Evidence ref"),
    });
    expect(sendProfileMessage).not.toHaveBeenCalled();
  } finally {
    if (originalUserData === undefined) delete process.env.RDC_AGENT_USER_DATA;
    else process.env.RDC_AGENT_USER_DATA = originalUserData;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('does not promote a child exception into a trusted source-grant failure', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-child-source-error-'));
  const originalUserData = process.env.RDC_AGENT_USER_DATA;
  process.env.RDC_AGENT_USER_DATA = root;
  try {
    const projectRoot = path.join(root, 'project');
    fs.mkdirSync(projectRoot);
    const project = await projectWorkspaceStore.createProject(projectRoot);
    const sessionId = sessionRecordStore.createSession(project.projectId).sessionId;
    const source = sessionArtifactResolver.write(sessionId, 'session://tool-outputs/source.json', '{"value":1}');
    const sendProfileMessage = vi.fn(async () => {
      throw new SessionArtifactError('ARTIFACT_NOT_FOUND', 'child-private-text');
    });
    const runner = wireSubagentRunner({
      sendProfileMessage,
      systemPromptForAgent: () => 'Review',
      getActiveTurn: () => delegatingTurn(),
    });
    const response = await runner.createSubagentTools('general', sessionId)[0]!.execute('child-error', {
      goal: 'Review',
      task: 'Review',
      scope: 'fixture',
      acceptedFacts: [],
      hypotheses: [],
      challengeRefs: [],
      negativePaths: [],
      inputArtifactRefs: [source.uri],
      requiredSkillIds: [],
      stopConditions: [],
      outputRequirements: 'Review',
      budget: {},
      profile: 'general',
    });
    expect(sendProfileMessage).toHaveBeenCalledOnce();
    const result = JSON.parse((response.content[0] as { text: string }).text);
    expect(result).toMatchObject({
      taskId: null,
      result: { disposition: 'blocked', error: 'SUBAGENT_EXECUTION_FAILED' },
    });
    expect(JSON.stringify(result)).not.toContain('child-private-text');
  } finally {
    if (originalUserData === undefined) delete process.env.RDC_AGENT_USER_DATA;
    else process.env.RDC_AGENT_USER_DATA = originalUserData;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  { mode: 'wait', firstDisposition: 'partial' },
  { mode: 'wait', firstDisposition: 'completed' },
  { mode: 'background', firstDisposition: 'completed' },
] as const)(
  'continues a $firstDisposition independent review with new raw evidence in $mode mode',
  async ({ mode, firstDisposition }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-source-continuation-'));
    const originalUserData = process.env.RDC_AGENT_USER_DATA;
    process.env.RDC_AGENT_USER_DATA = root;
    try {
      const projectRoot = path.join(root, 'project');
      fs.mkdirSync(projectRoot);
      const project = await projectWorkspaceStore.createProject(projectRoot);
      const sessionId = sessionRecordStore.createSession(project.projectId).sessionId;
      const source = sessionArtifactResolver.write(
        sessionId,
        'session://tool-outputs/findings.json',
        '{"finding":"compare the data"}',
      );
      const raw = sessionArtifactResolver.write(
        sessionId,
        'session://tool-outputs/measurements.json',
        '{"samples":[3,5,7]}',
      );
      const registry = new TaskRegistry(createSessionTaskStore(sessionId));
      const generator = await registry.createTask('Produce findings');
      const review = await registry.createTask('Review findings', {
        blockedBy: [generator.id],
        completionRequirements: [{ key: 'review', kind: 'text' }],
        executionRequirements: { mode: 'subagent', requiredSkillIds: [], independentOfTaskIds: [generator.id] },
      });
      const generation = await registry.startExecution(generator.id, {
        mode: 'direct',
        preparation: {
          sessionId,
          turnId: 'source-turn',
          runtimeFingerprint: 'a'.repeat(24),
          skills: [],
          inputArtifacts: [],
          selectedTurnCount: 0,
          requestsDomainCapability: false,
        },
      });
      await registry.settleExecution(generation.id, {
        expectedGeneration: generation.generation,
        status: 'completed',
        result: {
          disposition: 'completed',
          summary: 'Findings available',
          outputs: {},
          resultRef: source.uri,
          resultHash: source.hash,
        },
      });

      const budgets: Array<{ toolCalls: number; maxToolCalls: number; deadlineAt: number }> = [];
      const sendProfileMessage = vi.fn(
        async (_profile: string, _content: string, options?: AgentProfileTurnOptions) => {
          const child = options!.sessionId!;
          const granted = delegatedArtifactReferences(child)!;
          const budget = options!.policyBudget!;
          expect(options!.modelOverride).toEqual({ providerId: 'chatgpt-account', modelId: 'gpt-6-luna' });
          expect(options!.turnControls).toMatchObject({
            reasoningLevel: 'medium',
            fastModel: false,
            maxContextMode: false,
          });
          budgets.push({
            toolCalls: budget.toolCalls,
            maxToolCalls: budget.maxToolCalls,
            deadlineAt: budget.wallStartedAt + budget.maxWallTimeMs,
          });
          await options!.onTaskPreparation!({
            sessionId: child,
            turnId: 'review-turn',
            runtimeFingerprint: 'b'.repeat(24),
            capsuleHash: createHash('sha256').update(JSON.stringify(options!.frozenDelegationCapsule)).digest('hex'),
            skills: [],
            inputArtifacts: granted,
            selectedTurnCount: 0,
            requestsDomainCapability: false,
          });
          expect(resolveDelegatedArtifactRead(child, source.uri, source.hash).sessionId).toBe(sessionId);
          expect(() => resolveDelegatedArtifactRead(child, raw.uri, 'f'.repeat(64))).toThrow('frozen delegation grant');
          const hasRaw = granted.some((item) => item.uri === raw.uri);
          if (hasRaw) {
            const permitted = resolveDelegatedArtifactRead(child, raw.uri, raw.hash);
            expect(
              readArtifactPage(sessionArtifactResolver, permitted.sessionId, raw.uri, {
                expectedHash: permitted.expectedHash,
              }).text,
            ).toBe('{"samples":[3,5,7]}');
          } else {
            expect(() => resolveDelegatedArtifactRead(child, raw.uri, raw.hash)).toThrow('frozen delegation grant');
          }
          budget.toolCalls += 2;
          options!.onTerminalContext!({
            messages: [],
            status: 'complete',
            selectedTurnCount: 0,
            filteredArtifactCount: 0,
            executionIdentity: {} as never,
            completionDeclaration: {
              disposition: hasRaw ? 'completed' : firstDisposition,
              evidenceRefs: [],
              result: {
                summary: hasRaw ? 'Raw source reviewed' : 'Raw source missing',
                outputs: hasRaw
                  ? { review: 'Checked original samples.' }
                  : firstDisposition === 'completed'
                    ? { review: 'Bounded review; raw source missing.' }
                    : {},
                counterevidence: [],
                unresolved: hasRaw
                  ? []
                  : [
                      {
                        gap: 'Raw measurements were not granted',
                        attempted: 'Read granted refs.',
                        blocker: 'external' as const,
                        resumeWhen: 'The raw measurements are granted.',
                      },
                    ],
                scope: 'fixture',
                sideEffects: [],
                recoveryState: [],
              },
            },
          });
          return hasRaw ? 'Checked original samples.' : 'Raw measurements were not granted.';
        },
      );
      const runner = wireSubagentRunner({
        sendProfileMessage,
        systemPromptForAgent: () => 'Review',
        getActiveTurn: () => delegatingTurn(),
      });
      const background = createBackgroundSubagentService(runner);
      runner.setBackgroundStarter((input) => background.start(input));
      const tool = runner.createSubagentTools('general', sessionId)[0]!;
      const referencePage = 'https://example.org/guide?lang=en-US&section=lighting';
      const capsule: DelegationCapsule = {
        goal: 'Review findings',
        task: `Review against ${referencePage}`,
        scope: 'fixture',
        acceptedFacts: [],
        hypotheses: [],
        challengeRefs: [],
        negativePaths: [],
        inputArtifactRefs: [source.uri],
        requiredSkillIds: [],
        stopConditions: [],
        outputRequirements: 'Review the raw source',
        budget: { maxToolCalls: 8, maxWallTimeMs: 60_000 },
      };

      const dispatch = async (id: string, inputArtifactRefs: string[], budget: DelegationCapsule['budget']) => {
        const response = await tool.execute(id, {
          ...capsule,
          inputArtifactRefs,
          taskId: review.id,
          profile: 'general',
          mode,
          budget,
        } as never);
        if (mode === 'background') await background.join((response.details as { executionId: string }).executionId);
        return response;
      };
      // The source Task's settled result is granted without naming it.
      expect(tool.description).toContain('exact public URL');
      const receipt = await dispatch('review-first', [], capsule.budget);
      if (mode === 'wait') {
        const parentView = JSON.parse((receipt.content[0] as { text: string }).text);
        expect(parentView).toMatchObject({
          taskId: review.id,
          executionId: expect.any(String),
          result: {
            disposition: firstDisposition,
            scope: 'fixture',
            counterevidence: [],
            unresolved: expect.any(Array),
          },
        });
        expect(parentView).not.toHaveProperty('counterevidence');
      }
      expect(sendProfileMessage.mock.calls[0]![1]).toContain(referencePage);
      expect(sendProfileMessage.mock.calls[0]![1]).toContain(
        `Runtime-granted artifact references (read by URI; each is bound to its granted version):\n${source.uri}\n`,
      );
      const first = (await registry.listExecutions(review.id))[0]!;
      expect(first).toMatchObject({
        generation: 1,
        status: firstDisposition,
        budget: { toolCalls: 2, maxToolCalls: 8 },
        independentSources: [
          {
            taskId: generator.id,
            executionId: generation.id,
            generation: generation.generation,
            resultRef: source.uri,
            resultHash: source.hash,
          },
        ],
      });
      if (firstDisposition === 'completed') {
        await expect(dispatch('review-unchanged', [source.uri], capsule.budget)).rejects.toThrow('its result stands');
        expect(await registry.listExecutions(review.id)).toHaveLength(1);
      }
      await dispatch('review-retry', [source.uri, raw.uri], { maxToolCalls: 12, maxWallTimeMs: 120_000 });
      expect(sendProfileMessage.mock.calls[1]![1]).toContain(
        `Runtime-granted artifact references (read by URI; each is bound to its granted version):\n${source.uri}\n${raw.uri}\n`,
      );
      const executions = await registry.listExecutions(review.id);
      const second = executions.find((item) => item.generation === 2)!;
      expect(second).toMatchObject({
        taskId: review.id,
        generation: 2,
        status: 'completed',
        budget: { toolCalls: 2, maxToolCalls: 12, deadlineAt: expect.any(Number) },
        independentSources: first.independentSources,
      });
      // The retry's limits are the ones its delegation asks for; the first execution's consumption stays on it.
      expect(budgets).toEqual([
        { toolCalls: 0, maxToolCalls: 8, deadlineAt: first.budget.deadlineAt },
        { toolCalls: 0, maxToolCalls: 12, deadlineAt: second.budget.deadlineAt },
      ]);
      expect(await registry.listExecutions(generator.id)).toHaveLength(1);
      expect(sendProfileMessage).toHaveBeenCalledTimes(2);
    } finally {
      if (originalUserData === undefined) delete process.env.RDC_AGENT_USER_DATA;
      else process.env.RDC_AGENT_USER_DATA = originalUserData;
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

it('grants every delegation the evidence its granted records depend on', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-review-closure-'));
  const originalUserData = process.env.RDC_AGENT_USER_DATA;
  process.env.RDC_AGENT_USER_DATA = root;
  const readAll = vi.spyOn(InvestigationSnapshot.prototype, 'graphRecords');
  try {
    const projectRoot = path.join(root, 'project');
    fs.mkdirSync(projectRoot);
    const project = await projectWorkspaceStore.createProject(projectRoot);
    const sessionId = sessionRecordStore.createSession(project.projectId).sessionId;
    const source = sessionArtifactResolver.write(
      sessionId,
      'session://tool-outputs/findings.json',
      '{"finding":"anchor"}',
    );
    const claim = sessionArtifactResolver.write(
      sessionId,
      'session://investigation/claim-anchor.json',
      '{"claimId":"anchor"}',
    );
    const evidence = sessionArtifactResolver.write(
      sessionId,
      'session://investigation/ev-anchor.json',
      '{"evidenceId":"ev-anchor"}',
    );
    const raw = sessionArtifactResolver.write(sessionId, 'session://tool-outputs/history.json', '{"history":[]}');
    readAll.mockReturnValue([
      {
        contentUri: claim.uri,
        contentHash: claim.hash,
        manifest: { kind: 'claim', status: 'ready' },
        record: { claimId: 'anchor', worldStateId: 'ws-none', experimentId: null, compactProvenance: null },
      },
      {
        contentUri: evidence.uri,
        contentHash: evidence.hash,
        manifest: { kind: 'evidence', status: 'ready' },
        record: {
          evidenceId: 'ev-anchor',
          worldStateId: 'ws-none',
          claimIds: ['anchor'],
          artifactRefs: [{ uri: raw.uri, expectedHash: raw.hash }],
        },
      },
    ] as never);
    let granted: Array<{ uri: string; hash: string }> = [];
    const sendProfileMessage = vi.fn(async (_profile: string, _content: string, options?: AgentProfileTurnOptions) => {
      granted = delegatedArtifactReferences(options!.sessionId!)!;
      return 'not reviewed';
    });
    const runner = wireSubagentRunner({
      sendProfileMessage,
      systemPromptForAgent: () => 'Review',
      getActiveTurn: () => delegatingTurn(),
    });
    const delegate = (callId: string, requiredSkillIds: string[]) =>
      runner.createSubagentTools('general', sessionId)[0]!.execute(callId, {
        goal: 'Review findings',
        task: 'Review',
        scope: 'fixture',
        acceptedFacts: [],
        hypotheses: [],
        challengeRefs: [],
        negativePaths: [],
        inputArtifactRefs: [source.uri, claim.uri],
        requiredSkillIds,
        stopConditions: [],
        outputRequirements: 'Review',
        budget: {},
        profile: 'general',
        mode: 'wait',
      } as never);
    await delegate('closure', []);
    expect(granted.map((ref) => ref.uri)).toEqual([source.uri, claim.uri, evidence.uri, raw.uri]);
    // A review, by its method alone, also starts with the records it judges.
    await delegate('review', ['skeptic-review']);
    const [plain, review] = sendProfileMessage.mock.calls.map((sent) => sent[1]);
    expect(plain).toContain('Runtime evidence closure: 2 dependent record or raw artifact reference(s) were added');
    expect(plain).not.toContain('Review material');
    expect(review).toContain('Review material, current versions, already counted as read (2)');
  } finally {
    readAll.mockRestore();
    if (originalUserData === undefined) delete process.env.RDC_AGENT_USER_DATA;
    else process.env.RDC_AGENT_USER_DATA = originalUserData;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('tells the parent which dependencies the grant left out', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-review-omitted-'));
  const originalUserData = process.env.RDC_AGENT_USER_DATA;
  process.env.RDC_AGENT_USER_DATA = root;
  const readAll = vi.spyOn(InvestigationSnapshot.prototype, 'graphRecords');
  try {
    const projectRoot = path.join(root, 'project');
    fs.mkdirSync(projectRoot);
    const project = await projectWorkspaceStore.createProject(projectRoot);
    const sessionId = sessionRecordStore.createSession(project.projectId).sessionId;
    const claim = sessionArtifactResolver.write(
      sessionId,
      'session://investigation/claim-wide.json',
      '{"claimId":"wide"}',
    );
    const related = Array.from({ length: REVIEW_CLOSURE_MAX_ADDED_REFS + 1 }, (_, index) =>
      sessionArtifactResolver.write(sessionId, `session://investigation/ev-${index}.json`, `{"evidenceId":"${index}"}`),
    );
    readAll.mockReturnValue([
      {
        contentUri: claim.uri,
        contentHash: claim.hash,
        manifest: { kind: 'claim', status: 'ready' },
        record: { claimId: 'wide', worldStateId: 'ws-none', experimentId: null, compactProvenance: null },
      },
      ...related.map((written, index) => ({
        contentUri: written.uri,
        contentHash: written.hash,
        manifest: { kind: 'evidence', status: 'ready' },
        record: { evidenceId: `ev-${index}`, worldStateId: 'ws-none', claimIds: ['wide'], artifactRefs: [] },
      })),
    ] as never);
    const runner = wireSubagentRunner({
      sendProfileMessage: vi.fn(async () => 'reviewed'),
      systemPromptForAgent: () => 'Review',
      getActiveTurn: () => delegatingTurn(),
    });
    const result = await runner.createSubagentTools('general', sessionId)[0]!.execute('review-omitted', {
      goal: 'Review findings',
      task: 'Review',
      scope: 'fixture',
      acceptedFacts: [],
      hypotheses: [],
      challengeRefs: [],
      negativePaths: [],
      inputArtifactRefs: [claim.uri],
      requiredSkillIds: [],
      stopConditions: [],
      outputRequirements: 'Review',
      budget: {},
      profile: 'general',
      mode: 'wait',
    } as never);
    const projected = JSON.parse((result.content[0] as { text: string }).text) as { notGranted?: string[] };
    expect(projected.notGranted).toEqual([`${related.at(-1)!.uri} (limit)`]);
  } finally {
    readAll.mockRestore();
    if (originalUserData === undefined) delete process.env.RDC_AGENT_USER_DATA;
    else process.env.RDC_AGENT_USER_DATA = originalUserData;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('returns what a failed child had already written, so the parent can build on it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-child-failed-'));
  const originalUserData = process.env.RDC_AGENT_USER_DATA;
  process.env.RDC_AGENT_USER_DATA = root;
  try {
    const projectRoot = path.join(root, 'project');
    fs.mkdirSync(projectRoot);
    const project = await projectWorkspaceStore.createProject(projectRoot);
    const sessionId = sessionRecordStore.createSession(project.projectId).sessionId;
    let written = '';
    const runner = wireSubagentRunner({
      sendProfileMessage: vi.fn(async (_profile: string, _content: string, options?: AgentProfileTurnOptions) => {
        const output = sessionArtifactResolver.write(sessionId, 'session://tool-outputs/early-read.json', '{"read":1}');
        grantDelegatedOutput(options!.sessionId!, output.uri, output.hash);
        written = output.uri;
        throw new TypeError('fetch failed');
      }),
      systemPromptForAgent: () => 'Read',
      getActiveTurn: () => delegatingTurn(),
    });
    const result = await runner.createSubagentTools('general', sessionId)[0]!.execute('child-failed', {
      goal: 'Read the replay',
      task: 'Read',
      scope: 'fixture',
      acceptedFacts: [],
      hypotheses: [],
      challengeRefs: [],
      negativePaths: [],
      inputArtifactRefs: [],
      requiredSkillIds: [],
      stopConditions: [],
      outputRequirements: 'Readings',
      budget: {},
      profile: 'general',
      mode: 'wait',
    } as never);
    expect(result.isError).toBe(true);
    const projected = JSON.parse((result.content[0] as { text: string }).text) as { writtenBeforeStop?: string[] };
    expect(projected.writtenBeforeStop).toEqual([written]);
  } finally {
    if (originalUserData === undefined) delete process.env.RDC_AGENT_USER_DATA;
    else process.env.RDC_AGENT_USER_DATA = originalUserData;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
