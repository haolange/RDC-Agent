import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bareInvestigationHash } from '@shared/types/renderdocInvestigation';
import { asScriptCalls } from '../../testing/asScriptCalls';
import { toolFailure, toolResultMessage } from '../../runtime/toolFailure';
import { formatSessionArtifactUri } from '../../sessions/artifacts/sessionArtifactContract';
import { formatInvestigationContentHash } from '../../investigation/investigationHash';
import {
  renderInvestigationPlanContract,
  type InvestigationPlanContract,
} from '../../sessions/run/investigationPlanContract';
import {
  baselineWorld,
  createInvestigationHarness,
  evidenceOf,
  hypothesisClaim,
  sampleChallenge,
  sampleCheckpoint,
  SESSION_ID,
  writeDraft,
} from '../../testing/investigationTestFixtures';
import {
  buildClosingReviewMaterials,
  closingProgressKey,
  closingWorkKey,
  readClosingAgreement,
  readClosingWorkIndex,
  stopStandardSection,
  writesOnlyReports,
  type ClosingReviewSources,
  type ClosingReviewSubject,
} from './ClosingReviewMaterials';
import type { TaskExecutionRecord, TaskRecord } from '../tasks/TaskContracts';
import type { AgentMessage, ToolResultMessage } from '../core/types';
import type { TurnCompletionDeclaration } from './TurnCoordinator';

/** The stop standard as the built-in investigation method defines it. */
const STOP_STANDARD = stopStandardSection(
  readFileSync('resources/agent-runtime/skills/renderdoc-execution/SKILL.md', 'utf8'),
);
const PLAN_URI = 'session://plans/plan-1-abc.md';
const PLAN_HASH = 'a'.repeat(64);
const CONTRACT: InvestigationPlanContract = {
  mission: 'debugger',
  verificationTarget: 'observed_evidence',
  requiredOutputs: [
    { key: 'provenance', kind: 'text', description: 'Which overlay the marked region was cropped from.' },
  ],
  independentReview: { profileId: 'verifier' },
};
const PLAN = [
  '# Provenance of the marked region',
  '',
  '## 什么时候停，交付什么',
  'If the source cannot be verified and every authorized route is used, a partial result is allowed.',
  '',
  renderInvestigationPlanContract(CONTRACT),
].join('\n');

function writeImage(resolver: ReturnType<typeof createInvestigationHarness>['resolver'], name: string, body: string) {
  const uri = formatSessionArtifactUri('investigation', `archive/${name}`);
  const written = resolver.write(SESSION_ID, uri, body, { mimeType: 'application/json' });
  return { uri, hash: formatInvestigationContentHash(written.hash) };
}

async function scenario(withOriginal: boolean) {
  const harness = createInvestigationHarness('gpu-closing-');
  const { resolver, service } = harness;
  await writeDraft(service, 'world_state', baselineWorld('ws'));
  const crop = writeImage(resolver, 'crop.json', '{"png":"crop"}');
  await writeDraft(service, 'evidence', evidenceOf('ws', crop, 'ev-crop'));
  const original = withOriginal ? writeImage(resolver, 'original.json', '{"png":"original"}') : null;
  const receipt = withOriginal ? writeImage(resolver, 'read-receipt.json', '{"rect":[1,0,1,1]}') : null;
  if (original && receipt) {
    await writeDraft(service, 'evidence', {
      ...evidenceOf('ws', original, 'ev-original'),
      artifactRefs: [original, receipt].map((ref) => ({ uri: ref.uri, expectedHash: ref.hash })),
    });
  }
  await writeDraft(service, 'checkpoint', {
    ...sampleCheckpoint({ currentWorldStateId: 'ws' }),
    unresolvedFrontier: 'Crop source.',
  });
  const tasks: TaskRecord[] = [
    {
      id: 'provenance',
      subject: 'Verify the crop provenance',
      description: '',
      status: 'partial',
      statusReason: 'Only the crop was reviewed.',
      blockedBy: [],
      blocks: [],
      completionRequirements: [{ key: 'provenance', kind: 'text' }],
      executionRequired: true,
      executionIds: ['exec-1'],
      revision: 1,
    } as unknown as TaskRecord,
  ];
  const executions: TaskExecutionRecord[] = [
    {
      id: 'exec-1',
      taskId: 'provenance',
      mode: 'subagent',
      status: 'partial',
      preparation: { profileId: 'verifier' },
      result: {
        disposition: 'partial',
        summary: 'The crop shows a green pixel; its source was not provided.',
        outputs: {},
        reviewedArtifacts: [{ uri: crop.uri, hash: crop.hash }],
      },
    } as unknown as TaskExecutionRecord,
  ];
  const messages: AgentMessage[] = [];
  let permissionRevision = 1;
  const sources: ClosingReviewSources = {
    investigation: service,
    receipts: { listWithRefs: () => [] },
    tasks: () => ({ readConsistentSnapshot: async () => ({ tasks, executions }) }),
    toolOutputCount: () => 0,
    readPlan: () => PLAN,
    activeDelegations: async () => [],
    permission: () => ({ mode: 'default', revision: permissionRevision }),
  };
  const subject: ClosingReviewSubject = {
    sessionId: SESSION_ID,
    turnStartedAt: 0,
    approved: {
      offer: { plan: { uri: PLAN_URI, hash: PLAN_HASH }, approvedAt: '2026-09-01T00:00:00.000Z' } as never,
      investigation: CONTRACT,
    },
    userMessages: () => ['Which overlay was the marked region cropped from? Only read the attached archive.'],
    stopStandard: STOP_STANDARD,
    reportProfiles: new Set(['reporter']),
    effectivePlan: {
      accessCeiling: 'read-only',
      toolAllowlist: ['artifact_read', 'subagent'],
      skillIntersection: null,
      profileDelegates: ['verifier'],
    },
    messages: () => messages,
    capture: () => 'none',
    restoreFailure: () => null,
    budget: () => ({
      providerRequestsLeft: 20,
      providerRequestLimit: 40,
      toolCalls: 6,
      maxToolCalls: null,
      wallMsLeft: null,
    }),
  };
  return {
    ...harness,
    crop,
    original,
    receipt,
    tasks,
    executions,
    messages,
    sources,
    subject,
    bumpPermission: () => (permissionRevision += 1),
  };
}

const partial = (summary: string): TurnCompletionDeclaration => ({
  disposition: 'partial',
  evidenceRefs: [],
  result: {
    summary,
    outputs: {},
    counterevidence: [],
    unresolved: [
      {
        gap: 'Crop provenance',
        attempted: 'Reviewed the crop.',
        blocker: 'external',
        resumeWhen: 'A source is given.',
      },
    ],
    scope: 'archive only',
    sideEffects: [],
    recoveryState: [],
  },
});

async function materialsFor(state: Awaited<ReturnType<typeof scenario>>, budgetTokens = 64_000) {
  const agreement = readClosingAgreement(state.subject, state.sources);
  const index = await readClosingWorkIndex(state.subject, 0, state.sources);
  return {
    agreement,
    index,
    materials: buildClosingReviewMaterials({
      subject: state.subject,
      agreement,
      index,
      declaration: partial('Pipeline verified; crop source open.'),
      previousVerdicts: [],
      budgetTokens,
    }),
  };
}

describe('closing review materials', () => {
  it('carries the built-in method’s stop standard in the agreement, and refuses a method without one', async () => {
    const state = await scenario(true);
    const { agreement } = await materialsFor(state);
    expect(STOP_STANDARD.startsWith('## 交付标准')).toBe(true);
    expect(STOP_STANDARD).not.toContain('\n## ');
    expect(agreement.content).toContain(JSON.stringify(STOP_STANDARD).slice(1, -1));
    expect(() => stopStandardSection('# Method\n## 调查主线\n1. Anchor.')).toThrow(
      'CLOSING_REVIEW_MATERIALS_UNAVAILABLE',
    );
  });

  it('carries the full plan, the user words and every exact reference the archive holds (case A)', async () => {
    const state = await scenario(true);
    const { agreement, materials } = await materialsFor(state);
    expect(agreement.content).toContain('Only read the attached archive.');
    expect(agreement.content).toContain('Which overlay the marked region was cropped from.');
    for (const ref of [state.crop, state.original!, state.receipt!]) {
      expect(materials.content).toContain(ref.uri);
      expect(materials.content).toContain(bareInvestigationHash(ref.hash));
    }
    const parsed = JSON.parse(materials.content);
    expect(parsed.requiredOutputs).toEqual([{ key: 'provenance', filledBy: [] }]);
    expect(parsed.records.tasks[0].executions[0]).toMatchObject({
      profileId: 'verifier',
      result: { reviewedArtifacts: [{ uri: state.crop.uri }] },
    });
    expect(parsed.feasibility).toMatchObject({ tools: ['artifact_read', 'subagent'], delegates: ['verifier'] });
    expect(parsed.omitted).toEqual([]);
  });

  it('offers no source reference when the archive holds only the crop (case B)', async () => {
    const state = await scenario(false);
    const { materials } = await materialsFor(state);
    expect(new Set(materials.content.match(/session:[^"]*\/archive\/[^"]*/g))).toEqual(new Set([state.crop.uri]));
  });

  it('sends only the open Challenges against what the declaration cites, with what each would change', async () => {
    const state = await scenario(false);
    const cited = await writeDraft(state.service, 'claim', hypothesisClaim('ws', 'claim-cited'));
    await writeDraft(state.service, 'claim', hypothesisClaim('ws', 'claim-aside'));
    await writeDraft(state.service, 'challenge', sampleChallenge({ challengeId: 'ch-cited', targetId: 'claim-cited' }));
    await writeDraft(state.service, 'challenge', sampleChallenge({ challengeId: 'ch-aside', targetId: 'claim-aside' }));
    const agreement = readClosingAgreement(state.subject, state.sources);
    const index = await readClosingWorkIndex(state.subject, 0, state.sources);
    const materials = buildClosingReviewMaterials({
      subject: state.subject,
      agreement,
      index,
      declaration: {
        ...partial('Cited claim delivered.'),
        evidenceRefs: [{ uri: cited.contentUri, hash: cited.contentHash }],
      },
      previousVerdicts: [],
      budgetTokens: 64_000,
    });
    const parsed = JSON.parse(materials.content);
    const sent = parsed.records.openChallenges as Array<{ challengeId: string; impact: unknown }>;
    expect(sent.map((item) => item.challengeId)).toEqual(['ch-cited']);
    expect(sent[0]!.impact).toMatchObject({ overturns: expect.any(String), nextStep: expect.any(String) });
    expect(parsed.counts.otherOpenChallenges).toBe(1);
  });

  it('sends every open Challenge when the declaration cites no investigation record', async () => {
    const state = await scenario(false);
    await writeDraft(state.service, 'claim', hypothesisClaim('ws', 'claim-relation'));
    await writeDraft(state.service, 'claim', hypothesisClaim('ws', 'claim-saving'));
    await writeDraft(
      state.service,
      'challenge',
      sampleChallenge({ challengeId: 'ch-relation', mission: 'analyzer', targetId: 'claim-relation' }),
    );
    await writeDraft(
      state.service,
      'challenge',
      sampleChallenge({ challengeId: 'ch-saving', mission: 'optimizer', targetId: 'claim-saving' }),
    );
    const materials = buildClosingReviewMaterials({
      subject: state.subject,
      agreement: readClosingAgreement(state.subject, state.sources),
      index: await readClosingWorkIndex(state.subject, 0, state.sources),
      declaration: partial('Delivered without citing a record.'),
      previousVerdicts: [],
      budgetTokens: 64_000,
    });
    const parsed = JSON.parse(materials.content);
    const sent = parsed.records.openChallenges as Array<{ challengeId: string; impact: Record<string, string> }>;
    expect(sent.map((item) => item.challengeId).sort()).toEqual(['ch-relation', 'ch-saving']);
    expect(sent.map((item) => Object.keys(item.impact)).sort()).toEqual([['nextStep'], ['overturns']]);
    expect(parsed.counts.otherOpenChallenges).toBe(0);
  });

  it('keeps the work key across rewording and report rewrites but changes it with new facts', async () => {
    const state = await scenario(true);
    const first = closingWorkKey(await readClosingWorkIndex(state.subject, 0, state.sources), 'partial');
    await writeDraft(state.service, 'report', {
      title: 'Draft',
      mission: 'debugger',
      summary: 'x',
      claimIds: [],
      evidenceIds: [],
      experimentIds: [],
    });
    expect(closingWorkKey(await readClosingWorkIndex(state.subject, 0, state.sources), 'partial')).toBe(first);
    expect(closingWorkKey(await readClosingWorkIndex(state.subject, 0, state.sources), 'completed')).not.toBe(first);
    state.messages.push({
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'runtime_context',
      content: [{ type: 'text', text: '{}' }],
      isError: false,
      timestamp: 1,
    });
    expect(closingWorkKey(await readClosingWorkIndex(state.subject, 0, state.sources), 'partial')).toBe(first);
    state.messages.push({
      role: 'toolResult',
      toolCallId: 'call-2',
      toolName: 'artifact_read',
      content: [{ type: 'text', text: 'original pixels' }],
      isError: false,
      timestamp: 2,
    });
    const firstRead = closingWorkKey(await readClosingWorkIndex(state.subject, 0, state.sources), 'partial');
    expect(firstRead).not.toBe(first);
    // Reading identical existing content 3x keeps the same closingWorkKey; changing content flips it.
    state.messages.push({ ...(state.messages.at(-1) as ToolResultMessage), toolCallId: 'call-3', timestamp: 3 });
    state.messages.push({ ...(state.messages.at(-1) as ToolResultMessage), toolCallId: 'call-4', timestamp: 4 });
    expect(closingWorkKey(await readClosingWorkIndex(state.subject, 0, state.sources), 'partial')).toBe(firstRead);
    state.messages.push({
      role: 'toolResult',
      toolCallId: 'call-5',
      toolName: 'artifact_read',
      content: [{ type: 'text', text: 'different pixels' }],
      isError: false,
      timestamp: 5,
    });
    const afterChangedRead = closingWorkKey(await readClosingWorkIndex(state.subject, 0, state.sources), 'partial');
    expect(afterChangedRead).not.toBe(firstRead);
    // Live observation / execution tools keep multiset counting even when returning identical output.
    state.messages.push({
      role: 'toolResult',
      toolCallId: 'call-6',
      toolName: 'gpu',
      content: [{ type: 'text', text: 'pixel: 0.4' }],
      isError: false,
      timestamp: 6,
    });
    const afterLiveFirst = closingWorkKey(await readClosingWorkIndex(state.subject, 0, state.sources), 'partial');
    expect(afterLiveFirst).not.toBe(afterChangedRead);
    state.messages.push({ ...(state.messages.at(-1) as ToolResultMessage), toolCallId: 'call-7', timestamp: 7 });
    const afterRead = closingWorkKey(await readClosingWorkIndex(state.subject, 0, state.sources), 'partial');
    expect(afterRead).not.toBe(afterLiveFirst);
    // A tool that reports the current state of the working tree is a check, not a read of fixed content.
    state.messages.push({
      role: 'toolResult',
      toolCallId: 'call-8',
      toolName: 'git_status',
      content: [{ type: 'text', text: 'clean' }],
      isError: false,
      timestamp: 8,
    });
    const afterStateFirst = closingWorkKey(await readClosingWorkIndex(state.subject, 0, state.sources), 'partial');
    state.messages.push({ ...(state.messages.at(-1) as ToolResultMessage), toolCallId: 'call-9', timestamp: 9 });
    const afterState = closingWorkKey(await readClosingWorkIndex(state.subject, 0, state.sources), 'partial');
    expect(afterState).not.toBe(afterStateFirst);
    state.executions[0] = { ...state.executions[0]!, status: 'completed' };
    const afterSettle = closingWorkKey(await readClosingWorkIndex(state.subject, 0, state.sources), 'partial');
    expect(afterSettle).not.toBe(afterState);
    state.bumpPermission();
    const afterPermission = closingWorkKey(await readClosingWorkIndex(state.subject, 0, state.sources), 'partial');
    expect(afterPermission).not.toBe(afterSettle);
    expect(closingWorkKey(await readClosingWorkIndex(state.subject, 1, state.sources), 'partial')).not.toBe(
      afterPermission,
    );
  });

  it('reads the calls a script made exactly like direct ones', async () => {
    const state = await scenario(true);
    const timestamp = state.subject.turnStartedAt + 1;
    const results: ToolResultMessage[] = [
      {
        ...toolResultMessage({ id: 'a', name: 'gpu' }, { content: [{ type: 'text', text: 'pixel: 0.4' }] }),
        timestamp,
      },
      {
        ...toolResultMessage({ id: 'b', name: 'gpu' }, toolFailure('GPU_NATIVE_FAILURE', 'replay event not restored')),
        timestamp,
      },
    ];
    const before = state.messages.length;
    const read = async () => {
      const index = await readClosingWorkIndex(state.subject, 0, state.sources);
      return { evidentialResults: index.evidentialResults, failedThisTurn: index.failedThisTurn };
    };
    state.messages.push(...results);
    const direct = await read();
    state.messages.splice(before, results.length, ...asScriptCalls(results));
    expect(await read()).toEqual(direct);
    expect(direct.failedThisTurn).toContainEqual({ tool: 'gpu', error: 'replay event not restored' });
  });

  it('keeps the work key when a report-only delegate writes the report, and changes it for any other delegate', async () => {
    const state = await scenario(true);
    const delegation = (toolCallId: string, profile: string, timestamp: number): ToolResultMessage => ({
      role: 'toolResult',
      toolCallId,
      toolName: 'subagent',
      content: [{ type: 'text', text: `{"status":"complete","profile":"${profile}"}` }],
      isError: false,
      details: { subagentId: toolCallId, profile, status: 'complete' },
      timestamp,
    });
    const accepted = closingWorkKey(await readClosingWorkIndex(state.subject, 0, state.sources), 'partial');
    state.messages.push(delegation('call-report', 'reporter', 1));
    await writeDraft(state.service, 'report', {
      title: 'Final',
      mission: 'debugger',
      summary: 'x',
      claimIds: [],
      evidenceIds: [],
      experimentIds: [],
    });
    const index = await readClosingWorkIndex(state.subject, 0, state.sources);
    expect(closingWorkKey(index, 'partial')).toBe(accepted);
    const citing = (hash: string) => ({
      disposition: 'partial' as const,
      evidenceRefs: [{ uri: 'session://report', hash }],
    });
    expect(closingWorkKey(index, citing('a'.repeat(64)))).toBe(closingWorkKey(index, citing('b'.repeat(64))));
    state.messages.push(delegation('call-verify', 'verifier', 2));
    expect(closingWorkKey(await readClosingWorkIndex(state.subject, 0, state.sources), 'partial')).not.toBe(accepted);
    expect(writesOnlyReports({ accessCeiling: 'read-only', investigationWrites: ['report', 'visual_report'] })).toBe(
      true,
    );
    expect(writesOnlyReports({ accessCeiling: 'read-only', investigationWrites: ['knowledge_proposal'] })).toBe(false);
    expect(writesOnlyReports({ accessCeiling: 'full', investigationWrites: ['report'] })).toBe(false);
  });

  it('counts records, receipts, Task results and user messages as progress, and not reads, probes or reports', async () => {
    const state = await scenario(true);
    const progress = async () => closingProgressKey(await readClosingWorkIndex(state.subject, 0, state.sources));
    const start = await progress();
    state.messages.push({
      role: 'toolResult',
      toolCallId: 'call-probe',
      toolName: 'gpu',
      content: [{ type: 'text', text: 'pixel: 0.4' }],
      isError: false,
      timestamp: 1,
    });
    await writeDraft(state.service, 'report', {
      title: 'Draft',
      mission: 'debugger',
      summary: 'x',
      claimIds: [],
      evidenceIds: [],
      experimentIds: [],
    });
    expect(await progress()).toBe(start);
    await writeDraft(state.service, 'world_state', baselineWorld('ws-progress'));
    const afterRecord = await progress();
    expect(afterRecord).not.toBe(start);
    state.executions[0] = { ...state.executions[0]!, status: 'completed' };
    const afterSettle = await progress();
    expect(afterSettle).not.toBe(afterRecord);
    const userMessages = state.subject.userMessages();
    state.subject.userMessages = () => [...userMessages, 'Also check the shadow pass.'];
    expect(await progress()).not.toBe(afterSettle);
  });

  it('names what the budget left out and fails rather than pass when the mandatory part cannot fit', async () => {
    const state = await scenario(true);
    const { agreement, index, materials } = await materialsFor(state);
    const tight = buildClosingReviewMaterials({
      subject: state.subject,
      agreement,
      index,
      declaration: partial('Pipeline verified; crop source open.'),
      previousVerdicts: [],
      budgetTokens: Math.ceil(materials.content.length / 4) - 40,
    });
    const parsed = JSON.parse(tight.content) as {
      omitted: Array<{ section: string; sent: number; omitted: number }>;
      records: Record<string, unknown[]>;
    };
    expect(parsed.omitted).toEqual([{ section: 'evidence', sent: 1, omitted: 1, reason: 'input budget' }]);
    expect(parsed.records.checkpoint).toHaveLength(1);
    expect(() =>
      buildClosingReviewMaterials({
        subject: state.subject,
        agreement,
        index,
        declaration: partial('x'.repeat(4000)),
        previousVerdicts: [],
        budgetTokens: 200,
      }),
    ).toThrow(expect.objectContaining({ code: 'CLOSING_REVIEW_CONTEXT_LIMIT' }));
  });

  it('carries structured programChecklist status and invalidates closingWorkKey when userOverride/waivedChecks change', async () => {
    const state = await scenario(true);
    const agreement = readClosingAgreement(state.subject, state.sources);
    const index = await readClosingWorkIndex(state.subject, 0, state.sources);
    const baseDecl = partial('User requested early stop');
    const overrideDecl: TurnCompletionDeclaration = {
      ...baseDecl,
      userOverride: {
        userMessageId: 'msg-user-stop',
        reason: 'Stop after localization',
        waivedChecks: ['independent_verifier'],
        verifiedUserMessage: 'Stop here',
      },
    };
    const materials = buildClosingReviewMaterials({
      subject: state.subject,
      agreement,
      index,
      declaration: overrideDecl,
      completedGaps: [
        {
          id: 'mission_report:checkpoint',
          code: 'MISSION_COMPLETION_DENIED',
          reason: 'missing checkpoint',
          fix: 'write checkpoint',
        },
      ],
      previousVerdicts: [],
      budgetTokens: 64_000,
    });
    const parsed = JSON.parse(materials.content) as {
      programChecklist: {
        declaredDisposition: string;
        completedEligible: boolean;
        completedUnmetChecks: Array<{ id: string }>;
        waivedChecks: string[];
      };
    };
    expect(parsed.programChecklist.declaredDisposition).toBe('partial');
    expect(parsed.programChecklist.completedEligible).toBe(false);
    expect(parsed.programChecklist.completedUnmetChecks[0]?.id).toBe('mission_report:checkpoint');
    expect(parsed.programChecklist.waivedChecks).toEqual(['independent_verifier']);
    expect(closingWorkKey(index, baseDecl)).not.toBe(closingWorkKey(index, overrideDecl));
  });
});
