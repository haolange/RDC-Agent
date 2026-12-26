import { describe, expect, it, vi } from 'vitest';

vi.mock('./DirectTaskTurnLifecycle', async (importOriginal) => ({
  declaredTaskSettlement: (await importOriginal<typeof import('./DirectTaskTurnLifecycle')>()).declaredTaskSettlement,
  listUnfinishedDirectTasks: vi.fn(async () => []),
  listActiveDelegations: vi.fn(async () => []),
}));

import { bindRdcTurn, freezeRdcTurnBinding } from '../../rdc/RdcTurnBindings';
import { runtimePermissionStateService } from '../../runtime/RuntimePermissionStateService';
import {
  containsAnswerSurface,
  createApprovedGoalClosingCheck,
  createCaptureRestorationFeedback,
  installCompletionReadinessGaps,
  recordTerminalReplayRestoration,
} from './AgentTurnCompletionGuards';
import { ApprovedCaptureController } from './ApprovedCaptureController';
import { CLOSING_PAUSE_INSTRUCTION } from './ClosingReviewGate';
import { renderRestorationNotice } from './ReplayInterventionRestoration';
import { CompletionChecklistError, collectCompletionGaps, type CompletionGap } from './TurnCompletionChecklist';
import { createTurnCompletionTool } from './TurnControlTools';

import { TurnHandle, type TurnCompletionDeclaration } from './TurnCoordinator';
import type { ApprovedCaptureHost } from './ApprovedCaptureHostContract';
import type { RdcLifecyclePoint } from '../../rdc/RdcLifecycleReceipts';
import type { EffectiveRuntimePlan } from '../EffectiveRuntimePlan';
import type { AgentTurnRun } from './AgentTurnRunner';
import type { ClosingReviewGate } from './ClosingReviewGate';
import type { TaskRegistry } from '../tasks';

const settledRegistry = {
  requiredOutputGaps: async () => [],
  getTask: async () => null,
} as unknown as TaskRegistry;

function setup(gate: Partial<ClosingReviewGate>, registry = settledRegistry) {
  const turn = new TurnHandle({ sessionKey: 'closing-guard', turnId: 'turn', generation: 1 });
  const fullGate: ClosingReviewGate = {
    reviews: (disposition) => ['completed', 'partial', 'blocked'].includes(disposition),
    decide: vi.fn(),
    noteUnreviewedDeclaration: vi.fn(),
    noteConditionsChanged: vi.fn(),
    pendingObligation: () => undefined,
    acceptedIsCurrent: async () => true,
    terminalFailure: null,
    pausedForUser: false,
    pauseNotice: () => CLOSING_PAUSE_INSTRUCTION,
    noteDeclaration: () => false,
    noteRefusedDeclaration: () => false,
    ...gate,
  };
  const run = { turnHandle: turn, executionScopeId: 'closing-guard' } as unknown as AgentTurnRun;
  return { turn, check: createApprovedGoalClosingCheck(run, fullGate, registry) };
}

describe('approved goal closing check', () => {
  it('restates the pending closing-review action when the model writes a reply without declaring again', async () => {
    const { turn, check } = setup({
      pendingObligation: () => '# Closing Review Pending\nNext action: delegate the original.',
    });
    expect(turn.completionDeclaration).toBeNull();
    expect(await check()).toContain('# Closing Review Pending');
  });

  it('withdraws an accepted declaration once later work changed what it describes', async () => {
    let current = true;
    const { turn, check } = setup({ acceptedIsCurrent: async () => current });
    turn.completionDeclaration = { disposition: 'partial', evidenceRefs: [] };
    expect(await check()).toBeUndefined();
    current = false;
    expect(await check()).toContain('# Closing Review Required');
    expect(turn.completionDeclaration).toBeNull();
  });

  it('lets the turn end with a reply once the review has declined the limit of declarations', async () => {
    const openTask = {
      requiredOutputGaps: async () => [
        { key: 'root_cause', reason: 'no completed Task returns "root_cause" in its result.outputs.' },
      ],
      getTask: async () => null,
    } as unknown as TaskRegistry;
    const pending = () => '# Closing Review Pending';
    expect(await setup({ pendingObligation: pending }, openTask).check()).toContain('# Closing Review Pending');
    const { check } = setup({ pausedForUser: true, pendingObligation: pending }, openTask);
    expect(await check()).toBeUndefined();
    expect(await check(async () => undefined)).toBeUndefined();
  });

  it('ends a turn paused for the user without a terminal receipt, leaving the entry for Capture to recover', async () => {
    const turn = new TurnHandle({ sessionKey: 'closing-guard', turnId: 'turn', generation: 1 });
    turn.captureControl = { recordTerminalRestoration: async () => false } as unknown as TurnHandle['captureControl'];
    const run = {
      turnHandle: turn,
      executionScopeId: 'closing-guard',
      preparedRuntime: { effectivePlan: {} },
    } as unknown as AgentTurnRun;
    await expect(recordTerminalReplayRestoration(run)).rejects.toThrow('RDC_RESTORE_UNCONFIRMED');
    turn.closingReview = { pausedForUser: true } as unknown as ClosingReviewGate;
    await expect(recordTerminalReplayRestoration(run)).resolves.toBeUndefined();
  });

  it('leaves a budget pause the review does not judge to the existing obligations', async () => {
    const acceptedIsCurrent = vi.fn(async () => false);
    const { turn, check } = setup({ acceptedIsCurrent });
    turn.completionDeclaration = { disposition: 'budget_paused', evidenceRefs: [] };
    expect(await check()).toBeUndefined();
    expect(acceptedIsCurrent).not.toHaveBeenCalled();
  });
});

function captureControllerHarness(options?: {
  quarantined?: { contextId: string; leaseVersion: number } | null;
  agentId?: string;
  mayRestore?: boolean;
}) {
  const turn = new TurnHandle({ sessionKey: 's', turnId: 't', generation: 1 });
  turn.runtimePlan = {
    fingerprint: '1'.repeat(24),
    accessCeiling: 'full',
    policy: { deniedTools: options?.mayRestore ? [] : ['capture_restore'], approval: 'none', approvalFloorByTool: {} },
  } as unknown as EffectiveRuntimePlan;
  const cli = {
    enabled: true,
    command: 'rdc',
    argsPrefix: [],
    workingDirectory: '',
    env: {},
    noProgressTimeoutMs: 300_000,
  };
  bindRdcTurn(turn.runtimePlan, freezeRdcTurnBinding(cli, [], null));
  const entryPoint = {
    inputId: 'a',
    contentSha256: 'a'.repeat(64),
    deviceId: 'device',
    target: { textureId: 'target', outputSlot: 0 },
    isFinalOutput: false,
    native: {
      contextId: 'context-a',
      leaseVersion: 1,
      replaySessionId: 'replay-a',
      captureFileId: 'file-a',
      eventId: 42,
      replacementCount: 0,
      replacementFingerprint: '0'.repeat(64),
      processIdentity: {
        status: 'available' as const,
        daemon: { pid: 10, start_generation: 'win:1' },
        worker: { pid: 11, start_generation: 'win:2' },
      },
    },
  };
  let current: RdcLifecyclePoint | null = structuredClone(entryPoint);
  let quarantined = options?.quarantined ?? null;
  const host: ApprovedCaptureHost = {
    assertPlan: vi.fn(),
    pendingRecord: vi.fn(() => null),
    quarantinedContext: vi.fn(() => quarantined),
    sessionFaulted: vi.fn(() => false),
    recoverSession: vi.fn(async () => {}),
    bindingCurrent: vi.fn(() => true),
    prepareReceipts: vi.fn(),
    quiescent: vi.fn(async () => ({ openExperiments: [] })) as ApprovedCaptureHost['quiescent'],
    snapshot: vi.fn(async () => (current ? structuredClone(current) : null)),
    verifyDestination: vi.fn(async () => {}),
    open: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    restorePosition: vi.fn(async () => {}),
    recoveryGuard: vi.fn(() => () => {}),
    joinRecoveryChild: vi.fn(async () => {}),
    inspectRecovery: vi.fn() as ApprovedCaptureHost['inspectRecovery'],
    reopenAfterFailure: vi.fn(async () => {}),
    reprepare: vi.fn(async (prev) => prev),
    appendEpoch: vi.fn(async () => {}),
    writeReceipt: vi.fn(() => ({ uri: 'session://tool-outputs/1.json', expectedHash: `sha256:${'a'.repeat(64)}` })),
    quarantineChanged: vi.fn(),
  };
  const controller = new ApprovedCaptureController({
    sessionId: 's',
    projectId: 'p',
    planUri: 'session://plans/p.md',
    planHash: 'f'.repeat(64),
    turn,
    host,
  });
  turn.captureControl = controller;
  const run = {
    input: { agentId: options?.agentId ?? 'debugger' },
    turnHandle: turn,
    executionScopeId: 'closing-guard',
    preparedRuntime: { effectivePlan: {} },
    captureRestorationNeededForPartial: false,
  } as unknown as AgentTurnRun;
  const restorationFeedback = createCaptureRestorationFeedback(run);
  installCompletionReadinessGaps(run, async () => undefined, null, restorationFeedback);
  return {
    turn,
    host,
    controller,
    /** The restoration notice as the investigator reads it. */
    feedback: async (declaration: TurnCompletionDeclaration, restore = false) => {
      const notice = await restorationFeedback(declaration, { restore });
      return notice && renderRestorationNotice(notice);
    },
    setCurrent: (value: RdcLifecyclePoint | null) => {
      current = value;
    },
    setQuarantined: (value: typeof quarantined) => {
      quarantined = value;
    },
  };
}

const sampleBlockedDeclaration = (
  disposition: TurnCompletionDeclaration['disposition'] = 'blocked',
): TurnCompletionDeclaration => ({
  disposition,
  evidenceRefs: [],
  result: {
    summary: 'Cannot restore primary capture position.',
    outputs: {},
    counterevidence: [],
    unresolved: [
      {
        gap: 'Entry capture position cannot be restored',
        attempted: 'Called rdc_probe capture_restore',
        blocker: 'external',
        resumeWhen: 'User restores capture in Capture panel',
      },
    ],
    scope: 'Approved capture',
    sideEffects: [],
    recoveryState: [],
  },
});

describe('host capture restoration at turn_complete', () => {
  const drift = async (h: ReturnType<typeof captureControllerHarness>) => {
    await h.controller.initialize();
    const entry = (await h.host.snapshot(null as never))!;
    const drifted = structuredClone(entry);
    drifted.native.eventId = 7;
    h.setCurrent(drifted);
    vi.mocked(h.host.restorePosition).mockImplementation(async () => h.setCurrent(structuredClone(entry)));
  };

  it('restores and verifies the signed entry itself when the owning General may, and says so', async () => {
    runtimePermissionStateService.initialize('default');
    const h = captureControllerHarness({ agentId: 'general', mayRestore: true });
    await drift(h);
    const declaration = sampleBlockedDeclaration('partial');
    await expect(h.feedback(declaration)).resolves.toContain('Use rdc_probe capture_restore');
    expect(h.host.restorePosition).not.toHaveBeenCalled();
    await expect(h.feedback(declaration, true)).resolves.toBeUndefined();
    expect(h.host.restorePosition).toHaveBeenCalledOnce();
    expect(h.turn.takeCompletionNotes().join(' ')).toContain(
      'The host restored the capture to its signed entry position',
    );
  });

  it('keeps asking the model to restore when the policy denies the step or the Agent does not own the replay', async () => {
    runtimePermissionStateService.initialize('default');
    const denied = captureControllerHarness({ agentId: 'general', mayRestore: false });
    await drift(denied);
    await expect(denied.feedback(sampleBlockedDeclaration('partial'), true)).resolves.toContain(
      'Use rdc_probe capture_restore',
    );
    const observer = captureControllerHarness({ agentId: 'debugger', mayRestore: true });
    await drift(observer);
    await expect(observer.feedback(sampleBlockedDeclaration('partial'), true)).resolves.toContain(
      'Use rdc_probe capture_restore',
    );
    expect(denied.host.restorePosition).not.toHaveBeenCalled();
    expect(observer.host.restorePosition).not.toHaveBeenCalled();
  });
});

describe('capture restoration guard exits (R2)', () => {
  it('accepts blocked on the first declaration when action code A and status code B are unliftable, stamping both into captureRestoreFailures', async () => {
    const h = captureControllerHarness();
    await h.controller.initialize();
    const drifted = (await h.host.snapshot(null as never))!;
    drifted.native.eventId = 7;
    h.setCurrent(drifted);
    vi.mocked(h.host.restorePosition).mockRejectedValueOnce(
      new Error('TASK_EXECUTION_REQUIREMENTS: invalid transition'),
    );
    await expect(h.controller.restore()).rejects.toThrow('TASK_EXECUTION_REQUIREMENTS');

    vi.mocked(h.host.snapshot).mockRejectedValueOnce(
      new Error('RDC_SWITCH_BINDING_CHANGED: prepared replay binding changed'),
    );
    const decl = sampleBlockedDeclaration('blocked');
    await expect(h.feedback(decl)).resolves.toBeUndefined();
    expect(decl.captureRestoreFailures).toEqual([
      { source: 'restore', code: 'TASK_EXECUTION_REQUIREMENTS', exit: 'ask-user' },
      { source: 'status', code: 'RDC_SWITCH_BINDING_CHANGED', exit: 'ask-user' },
    ]);
  });

  it('rejects completed in the same unliftable failure state and prints predicate, both codes and exits, and valid dispositions', async () => {
    const h = captureControllerHarness();
    await h.controller.initialize();
    const drifted = (await h.host.snapshot(null as never))!;
    drifted.native.eventId = 7;
    h.setCurrent(drifted);
    vi.mocked(h.host.restorePosition).mockRejectedValueOnce(
      new Error('TASK_EXECUTION_REQUIREMENTS: invalid transition'),
    );
    await expect(h.controller.restore()).rejects.toThrow('TASK_EXECUTION_REQUIREMENTS');

    vi.mocked(h.host.snapshot).mockRejectedValueOnce(
      new Error('RDC_SWITCH_BINDING_CHANGED: prepared replay binding changed'),
    );
    const rejection = await h.feedback(sampleBlockedDeclaration('completed'));
    expect(rejection).toContain('# Capture Restoration Unconfirmed');
    expect(rejection).toContain('Checked:');
    expect(rejection).toContain('TASK_EXECUTION_REQUIREMENTS (exit: ask-user)');
    expect(rejection).toContain('RDC_SWITCH_BINDING_CHANGED (exit: ask-user)');
    expect(rejection).toContain('Declare blocked or partial with result.unresolved');
    expect(rejection).toContain('Do not declare completed');
  });

  it('still requires agent action for agent-recover exits and agent-liftable restore codes', async () => {
    // 1. Quarantined context (agent-recover)
    const q = captureControllerHarness();
    await q.controller.initialize();
    q.setQuarantined({ contextId: 'context-a', leaseVersion: 1 });
    await expect(q.controller.restore()).rejects.toThrow('RDC_CONTEXT_QUARANTINED');
    const qFeedback = await q.feedback(sampleBlockedDeclaration('blocked'));
    expect(qFeedback).toContain('RDC_CONTEXT_QUARANTINED (exit: agent-recover)');
    expect(qFeedback).toContain('can be lifted inside this turn');

    // 2. Agent-liftable restore prerequisites
    for (const code of [
      'RDC_SWITCH_CHILD_ACTIVE',
      'RDC_SWITCH_EXPERIMENT_OPEN',
      'RDC_SWITCH_REPLACEMENTS_ACTIVE',
    ] as const) {
      const h = captureControllerHarness();
      await h.controller.initialize();
      const drifted = (await h.host.snapshot(null as never))!;
      drifted.native.eventId = 7;
      h.setCurrent(drifted);
      vi.mocked(h.host.quiescent).mockRejectedValueOnce(new Error(`${code}: resolve first`));
      await expect(h.controller.restore()).rejects.toThrow(code);
      const decl = sampleBlockedDeclaration('blocked');
      const feedback = await h.feedback(decl);
      expect(feedback).toContain(`${code} (exit: agent-recover)`);
      expect(decl.captureRestoreFailures).toBeUndefined();
    }
  });

  it('records host failures on the turn_complete result and pauses once the restoration item stalls', async () => {
    const h = captureControllerHarness();
    await h.controller.initialize();
    const drifted = (await h.host.snapshot(null as never))!;
    drifted.native.eventId = 7;
    h.setCurrent(drifted);
    vi.mocked(h.host.snapshot).mockRejectedValue(new Error('RDC_SWITCH_BINDING_CHANGED: stale binding'));

    // 1. Unliftable blocked declaration carries host-recorded codes into turn_complete output
    const acceptGate = {
      reviews: (d: TurnCompletionDeclaration['disposition']) => ['completed', 'partial', 'blocked'].includes(d),
      decide: vi.fn(async () => ({
        accepted: true,
        text: 'Turn completion accepted: blocked.',
        details: { verdict: 'accept' as const, basis: 'External unliftable block.', reused: false },
      })),
      noteUnreviewedDeclaration: vi.fn(),
      noteConditionsChanged: vi.fn(),
      pendingObligation: () => undefined,
      acceptedIsCurrent: async () => true,
      terminalFailure: null,
      pausedForUser: false,
      pauseNotice: () => CLOSING_PAUSE_INSTRUCTION,
      noteDeclaration: () => false,
      noteRefusedDeclaration: () => false,
    } as unknown as ClosingReviewGate;
    h.turn.closingReview = acceptGate;
    const tool = createTurnCompletionTool(h.turn, async (declaration) => {
      const gaps = await collectCompletionGaps({ sessionId: null, turnHandle: h.turn, declaration });
      if (gaps.length) throw new CompletionChecklistError(gaps);
    });
    const acceptedResult = await tool.execute('call-ok', sampleBlockedDeclaration('blocked') as never);
    expect(acceptedResult.details).toMatchObject({
      disposition: 'blocked',
      captureRestoreFailures: [{ source: 'status', code: 'RDC_SWITCH_BINDING_CHANGED', exit: 'ask-user' }],
    });
    expect((acceptedResult.content[0] as { type: 'text'; text: string }).text).toContain(
      'Host-recorded capture restoration block: status: RDC_SWITCH_BINDING_CHANGED (exit: ask-user).',
    );
    await expect(
      recordTerminalReplayRestoration({ turnHandle: h.turn } as unknown as AgentTurnRun),
    ).resolves.toBeUndefined();

    // 2. Completed under the same block is refused as the capture_restore item; the gate's stall verdict pauses.
    const named: string[][] = [];
    h.turn.closingReview = {
      ...acceptGate,
      pauseNotice: () => `The completion check [capture_restore] stayed unmet.\n${CLOSING_PAUSE_INSTRUCTION}`,
      noteRefusedDeclaration: (gaps: readonly CompletionGap[]) => {
        named.push(gaps.map((gap) => gap.id));
        return named.length >= 3;
      },
    } as unknown as ClosingReviewGate;
    for (const attempt of [1, 2]) {
      await expect(tool.execute(`refuse-${attempt}`, sampleBlockedDeclaration('completed') as never)).rejects.toThrow(
        'Do not declare completed',
      );
    }
    const paused = tool.execute('refuse-limit', sampleBlockedDeclaration('completed') as never);
    await expect(paused).rejects.toThrow(CLOSING_PAUSE_INSTRUCTION);
    await expect(paused).rejects.toThrow('[capture_restore] RDC_RESTORE_UNCONFIRMED');
    expect(named).toEqual([['capture_restore'], ['capture_restore'], ['capture_restore']]);
  });
});

it('requires a standalone, non-code answer link from this turn', () => {
  const link = 'session://surfaces/0123456789abcdef.json#sha256:' + 'a'.repeat(64);
  const line = '[Interface](' + link + ')';
  const links = new Set([link]);
  expect(containsAnswerSurface('Result\n\n' + line, links)).toBe(true);
  expect(containsAnswerSurface('Inline ' + line, links)).toBe(false);
  expect(containsAnswerSurface('~~~md\n\n' + line + '\n\n~~~', links)).toBe(false);
  expect(containsAnswerSurface(line, new Set())).toBe(false);
});
