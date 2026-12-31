import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '@shared/errors/appError';
import { parseInvestigationPlanContract } from '../../sessions/run/investigationPlanContract';
import * as investigationPlanning from '../../gpu-tool/prepareInvestigationPlan';

import { runtimePermissionStateService } from '../../runtime/RuntimePermissionStateService';
import { agentPlanReviewRequestService } from '../interactions/AgentPlanReviewRequestService';
import { planReviewStateStore } from '../../sessions/run/PlanReviewStateStore';
import { delegationTraceStore } from '../workTrace/DelegationTraceStore';
import { planArtifactWriter } from '../../sessions/run/sessionPlanArtifact';
import { TaskRegistry } from '../tasks';
import {
  grantDelegatedArtifactAccess,
  resolveDelegatedArtifactRead,
} from '../../sessions/artifacts/DelegatedArtifactAccess';
import { StorageIo } from '../../runtime/StorageIo';
import { SessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';
import * as toolResultArtifacts from '../tools/ToolResultArtifactizer';
import { shellTool } from '../tools/primitives/ShellTool';
import { readFileTool } from '../tools/primitives/ReadFileTool';
import { readImageTool } from '../tools/primitives/ReadImageTool';
import { globTool } from '../tools/primitives/GlobTool';
import { grepTool } from '../tools/primitives/GrepTool';
import { writeFileTool } from '../tools/primitives/WriteFileTool';
import { editFileTool } from '../tools/primitives/EditFileTool';
import { codeInterpreterTool } from '../tools/primitives/CodeInterpreterTool';
import { deleteFileTool } from '../tools/file/DeleteFileTool';
import { bindGpuTurn, freezeGpuTurnBinding } from '../../gpu-tool/GpuTurnBindings';
import { parseGpuNativeResult } from '../../gpu-tool/GpuNativeProtocol';
import { directoryLinkType } from '../../platform/paths';
import { getGpuInteractionLock, setGpuInteractionLock } from '../../gpu-tool/GpuOperationCoordinator';
import { setGpuRuntimeContextForSession } from '../../gpu-tool/GpuRuntimeContextRegistry';
import { CONTRACT_OBLIGATIONS } from '../../testing/investigationTestFixtures';
import { readArtifactPage } from '../../testing/readArtifactPage';
import { toolFailure } from '../../runtime/toolFailure';
import { registerPolicyBudgetObserver } from './DelegationBudget';
import { sessionReadRootsFor, ToolExecutorFactory } from './ToolExecutorFactory';
import { createGpuTool } from './GpuTool';
import { createPolicyBudgetState, type TurnHandle } from './TurnCoordinator';
import { toolResourceArbiter, toolResourceKey } from './ToolResourceArbiter';
import type { AgentSlotRegistry } from './AgentSlotRegistry';
import type { DeferredToolActivationTracker } from './DeferredToolActivationTracker';
import type { AgentToolResult, AgentToolSpec } from '../agent/AgentTool';

/** Fakes that stand in for no particular tool declare the default class; others declare the production spec. */
const EXCLUSIVE_SPEC = {
  concurrency: 'exclusive',
  isReadOnly: false,
  isDestructive: false,
} as const satisfies AgentToolSpec;

beforeEach(() => {
  runtimePermissionStateService.initialize('default');
  runtimePermissionStateService.commitMode('default');
});
const handoffPreflight = vi.hoisted(() => vi.fn());
const userInputRequest = vi.hoisted(() => vi.fn<(input: unknown) => Promise<string>>());
vi.mock('../interactions/applyDeclaredHandoff', () => ({ assertDeclaredHandoffForPlan: handoffPreflight }));
vi.mock('electron', () => ({
  app: {
    getPath: () => process.env.TEMP ?? process.env.TMP ?? process.cwd(),
    getAppPath: () => process.cwd(),
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    decryptString: () => '',
    encryptString: (value: string) => Buffer.from(value),
  },
}));
vi.mock('../../settings/settings-core/SettingsService', () => ({
  settingsService: {
    agentDefinitions: () => [{ id: 'ask', enabled: true, skills: [] }],
    snapshot: () => ({
      revision: 1,
      user: { agentRuntime: { permissions: { mode: 'default' } }, appearance: { language: 'zh-CN' } },
    }),
  },
}));
vi.mock('../../settings/agent-manifests/AgentRuntimeConfigService', () => ({
  agentRuntimeConfigService: {
    loadSkill: () => null,
  },
}));
vi.mock('../core/ToolValidator', () => ({
  ToolValidationError: class ToolValidationError extends Error {},
  toolValidator: {
    validate: (_definition: unknown, args: Record<string, unknown> = {}) => args,
  },
}));
const { hookTrigger, hookHasMatch } = vi.hoisted(() => ({
  hookTrigger: vi.fn(async () => [] as Array<{ allowed: boolean; status: string }>),
  hookHasMatch: vi.fn(() => true),
}));
/** Every built EffectiveRuntimePlan carries its route capability. */
const gpuTool = createGpuTool('s', 'p', {
  access: 'execute',
  operations: 'execute',
  discovery: 'full',
  actions: ['capture_restore', 'capture_recover'],
});
const TEST_ROUTE_CAPABILITY = { visionInputMode: 'disabled' } as const;
const { permissionEvaluate } = vi.hoisted(() => ({
  permissionEvaluate: vi.fn(() => ({ action: 'allow' as const, temporaryPathRoots: [] as string[] })),
}));
const approvalRequest = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../hooks/HookEngine', () => ({
  hookEngine: {
    load: vi.fn(),
    hasMatchingHooks: hookHasMatch,
    trigger: hookTrigger,
    run: async () => ({ continue: true }),
  },
}));
// Decisions are audited before tools run; this suite checks execution, not the audit file.
vi.mock('../../runtime/AuditLog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../runtime/AuditLog')>()),
  auditLog: { record: vi.fn() },
}));
vi.mock('../../runtime/AppPathService', () => ({
  appPathService: {
    getUserResourcePaths: () => ({
      hooksPath: 'D:/hooks',
      instructionsPath: 'D:/instructions',
    }),
    getRuntimePaths: () => ({
      appStateRoot: process.env.TEMP ?? process.cwd(),
    }),
    getAppStatePaths: () => ({ tasksPath: 'unused-plan-task-fixture' }),
    getAppPath: () => process.cwd(),
  },
}));
vi.mock('../../sessions/store/sessionStores', () => ({
  sessionRecordStore: {
    getSessionAttachmentsDir: () => 'D:/sessions/session-a/attachments',
    getSessionArtifactsDir: (sessionId: string) => `D:/sessions/${sessionId}/session-artifacts`,
  },
}));
vi.mock('../permissions/AgentPermissionPolicy', () => ({
  agentPermissionPolicyService: {
    evaluate: permissionEvaluate,
  },
}));
vi.mock('../permissions/AgentToolApprovalRequestService', () => ({
  agentToolApprovalRequestService: {
    request: approvalRequest,
    autoReview: vi.fn(async () => ({
      verdict: 'deny',
      failedChecks: ['source-bound'],
      reason: 'Native mutation requires review.',
      reviewMethod: 'model',
    })),
  },
}));
vi.mock('../interactions/AgentUserInputRequestService', () => ({
  agentUserInputRequestService: { request: userInputRequest },
}));
vi.mock('../interactions/AgentPlanReviewRequestService', () => ({
  agentPlanReviewRequestService: { request: vi.fn(async () => 'rejected') },
}));

describe('ToolExecutorFactory', () => {
  it('invalidates a pending GPU call across a replay epoch and never borrows the next turn binding', async () => {
    const execute = vi.fn(async () => ({ content: [] }));
    const capabilities = {
      access: 'execute',
      operations: 'execute',
      discovery: 'full',
      actions: ['capture_restore', 'capture_recover'],
    } as const;
    const plan = { gpuCapabilities: capabilities, toolAllowlist: ['gpu'], accessCeiling: 'full' };
    const turn = { turnId: 'turn', generation: 1, isLive: () => true, runtimePlan: plan };
    const cli = {
      enabled: true,
      command: 'gpu',
      argsPrefix: [],
      workingDirectory: '',
      env: {},
      noProgressTimeoutMs: 300_000,
    };
    bindGpuTurn(plan, freezeGpuTurnBinding(cli));
    const factory = new ToolExecutorFactory({
      slots: {} as never,
      deferredActivation: {} as never,
      activeTurns: { getActiveTurn: () => turn as never },
      tools: { resolveRuntimeTools: () => ({ toolMap: new Map([['gpu', { ...gpuTool, execute }]]), definitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    const executor = preparedExecutor(factory, 'general', ['gpu'], 'owner', {
      sessionId: 'owner',
      turnId: 'turn',
      effectivePlan: plan as never,
    });
    const call = { type: 'toolCall', id: 'old', name: 'gpu', arguments: { action: 'capture_restore' } } as const;
    vi.spyOn(factory, 'triggerRuntimeHooks').mockImplementation(async (event) => {
      if (event === 'tool.before-call') {
        turn.runtimePlan = { ...plan };
        bindGpuTurn(
          turn.runtimePlan,
          freezeGpuTurnBinding(cli, [], { contextId: 'second', ownerSessionId: 'owner', version: 2 }),
        );
      }
      return { allowed: true };
    });
    await expect(executor.execute(call)).resolves.toMatchObject({
      isError: true,
      details: { code: 'PERMISSION_ADMISSION_STALE' },
    });
    turn.turnId = 'next';
    await expect(executor.execute({ ...call, id: 'late' })).resolves.toMatchObject({
      isError: true,
      details: { code: 'PERMISSION_ADMISSION_STALE' },
    });
    expect(execute).not.toHaveBeenCalled();
  });
  it('has the host recover a replay the call left quarantined and reports it beside the result', async () => {
    runtimePermissionStateService.commitMode('auto-review');
    let isolated = false;
    const recover = vi.fn(async () => ({
      changed: true,
      receipt: { uri: 'session://tool-outputs/rebuilt.json', expectedHash: `sha256:${'a'.repeat(64)}` },
      current: { inputId: 'a', deviceId: 'local', native: { eventId: 9 } },
    }));
    const turn = {
      generation: 1,
      isLive: () => true,
      captureControl: {
        assertLiveAccess: vi.fn(),
        quarantined: () => isolated,
        prepareRecovery: vi.fn(async () => {}),
        recover,
      },
      runtimePlan: null,
    };
    const tool = {
      name: 'gpu',
      description: 'probe',
      parameters: { type: 'object', properties: {} },
      spec: gpuTool.spec,
      execute: vi.fn(async () => {
        isolated = true;
        throw new Error('GPU_CLI_PROTOCOL: native result was truncated.');
      }),
    };
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as never,
      deferredActivation: {} as never,
      activeTurns: { getActiveTurn: () => turn as never },
      tools: {
        resolveRuntimeTools: () => ({
          toolMap: new Map([['gpu', tool]]) as never,
          definitions: [],
          deferredDefinitions: [],
        }),
      },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    vi.spyOn(factory, 'triggerRuntimeHooks').mockResolvedValue({ allowed: true });
    permissionEvaluate.mockReturnValue({ action: 'allow', risk: 'low', temporaryPathRoots: [] } as never);
    const executor = preparedExecutor(factory, 'general', ['gpu'], 'auto-recovery', {
      sessionId: 'auto-recovery',
      turnId: 'turn',
      projectId: 'p',
      projectRootPath: process.cwd(),
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['gpu'],
        skillIntersection: null,
        activatedDeferredTools: ['gpu'],
        accessCeiling: 'full',
      } as never,
    });
    const result = await executor.execute({
      id: 'probe',
      type: 'toolCall',
      name: 'gpu',
      arguments: { operation: 'event.search_actions', args: {} },
    });
    expect(result.isError).toBe(true);
    expect(recover).toHaveBeenCalledOnce();
    expect(result.details).toMatchObject({
      runtimeRecovery: { status: 'rebuilt', current: { eventId: 9 }, newBaselineRequired: true },
    });
  });

  it('joins a faulted child only after authorization and before waiting for the recovery resource', async () => {
    runtimePermissionStateService.commitMode('full-access');
    const prepareRecovery = vi.fn(async () => {});
    const effect = vi.fn(async () => ({ content: [] }));
    const turn = {
      generation: 1,
      isLive: () => true,
      captureControl: { prepareRecovery, assertLiveAccess: vi.fn(), quarantined: vi.fn(() => false) },
      runtimePlan: null,
    };
    const tool = {
      name: 'gpu',
      description: 'probe',
      parameters: { type: 'object', properties: {} },
      spec: gpuTool.spec,
      execute: effect,
    };
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as never,
      deferredActivation: {} as never,
      activeTurns: { getActiveTurn: () => turn as never },
      tools: {
        resolveRuntimeTools: () => ({
          toolMap: new Map([['gpu', tool]]) as never,
          definitions: [],
          deferredDefinitions: [],
        }),
      },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    vi.spyOn(factory, 'triggerRuntimeHooks').mockResolvedValue({ allowed: true });
    const executor = preparedExecutor(factory, 'general', ['gpu'], 'recovery-owner', {
      sessionId: 'recovery-owner',
      turnId: 'turn',
      projectId: 'p',
      projectRootPath: process.cwd(),
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['gpu'],
        skillIntersection: null,
        activatedDeferredTools: ['gpu'],
        accessCeiling: 'full',
      } as never,
    });
    const call = {
      id: 'recover',
      type: 'toolCall' as const,
      name: 'gpu',
      arguments: { action: 'capture_recover' },
    };
    permissionEvaluate.mockReturnValueOnce({ action: 'deny', risk: 'high', temporaryPathRoots: [] } as never);
    expect((await executor.execute(call)).isError).toBe(true);
    expect(prepareRecovery).not.toHaveBeenCalled();
    permissionEvaluate.mockReturnValue({ action: 'allow', risk: 'low', temporaryPathRoots: [] } as never);
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = toolResourceArbiter.runExclusive(
      toolResourceKey(process.cwd(), 'recovery-owner'),
      undefined,
      async () => {
        entered();
        await gate;
      },
    );
    await held;
    const running = executor.execute(call);
    try {
      await vi.waitFor(() =>
        expect(prepareRecovery).toHaveBeenCalledWith(runtimePermissionStateService.getSnapshot().revision, undefined),
      );
      expect(effect).not.toHaveBeenCalled();
      release();
      await Promise.all([holder, running]);
      expect(effect).toHaveBeenCalledOnce();
    } finally {
      release();
      await Promise.allSettled([holder, running]);
      permissionEvaluate.mockReturnValue({ action: 'allow', temporaryPathRoots: [] });
    }
  });

  it('does not announce execution while approval or a before-call hook is pending', async () => {
    let approve!: () => void;
    let continueHook!: () => void;
    const approval = new Promise<void>((resolve) => {
      approve = resolve;
    });
    const hook = new Promise<void>((resolve) => {
      continueHook = resolve;
    });
    approvalRequest.mockImplementationOnce(async () => {
      await approval;
      return true;
    });
    permissionEvaluate.mockReturnValueOnce({
      action: 'ask_user',
      risk: 'medium',
      reason: 'Review test effect',
      temporaryPathRoots: [],
    } as never);
    hookTrigger.mockImplementationOnce(async () => {
      await hook;
      return [];
    });
    const started = vi.fn();
    const effect = vi.fn(async () => {
      expect(started).toHaveBeenCalledTimes(1);
      return { content: [] };
    });
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as never,
      deferredActivation: {} as never,
      activeTurns: { getActiveTurn: () => null },
      tools: {
        resolveRuntimeTools: () => ({
          toolMap: new Map([['shell', { ...shellTool, execute: effect }]]),
          definitions: [],
          deferredDefinitions: [],
        }),
      },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    const executor = preparedExecutor(factory, 'general', ['shell'], 'start-boundary', {
      sessionId: 'start-boundary',
      turnId: 'start-turn',
      eventContext: { sessionId: 'start-boundary', turnId: 'start-turn' },
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['shell'],
        skillIntersection: null,
      } as never,
    });
    const execution = executor.execute(
      { id: 'effect', type: 'toolCall', name: 'shell', arguments: { command: 'Write-Output test' } },
      undefined,
      undefined,
      started,
    );
    try {
      await vi.waitFor(() => expect(approvalRequest).toHaveBeenCalled());
      expect(started).not.toHaveBeenCalled();
      approve();
      await vi.waitFor(() => expect(hookTrigger).toHaveBeenCalled());
      expect(started).not.toHaveBeenCalled();
      continueHook();
      await execution;
      expect(effect).toHaveBeenCalledTimes(1);
      expect(started).toHaveBeenCalledTimes(1);
    } finally {
      approve();
      continueHook();
      await execution;
    }
  });

  it('announces an unsafe effect only after the owning resource queue admits it', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = [vi.fn(), vi.fn()];
    const effect = vi.fn(async (id: string) => {
      if (id === 'first') await gate;
      return { content: [] };
    });
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as never,
      deferredActivation: {} as never,
      activeTurns: { getActiveTurn: () => null },
      tools: {
        resolveRuntimeTools: () => ({
          toolMap: new Map([['shell', { ...shellTool, execute: effect }]]),
          definitions: [],
          deferredDefinitions: [],
        }),
      },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    const executor = preparedExecutor(factory, 'general', ['shell'], 'queued-start', {
      sessionId: 'queued-start',
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['shell'],
        skillIntersection: null,
      } as never,
    });
    const hooks = vi.spyOn(factory, 'triggerRuntimeHooks').mockResolvedValue({ allowed: true });
    const first = executor.execute(
      { id: 'first', type: 'toolCall', name: 'shell', arguments: { command: 'Write-Output first' } },
      undefined,
      undefined,
      started[0],
    );
    let second: ReturnType<typeof executor.execute> | undefined;
    try {
      await vi.waitFor(() => expect(effect).toHaveBeenCalledTimes(1));
      second = executor.execute(
        { id: 'second', type: 'toolCall', name: 'shell', arguments: { command: 'Write-Output second' } },
        undefined,
        undefined,
        started[1],
      );
      await vi.waitFor(() => expect(hooks).toHaveBeenCalledTimes(2));
      expect(started[0]).toHaveBeenCalledTimes(1);
      expect(started[1]).not.toHaveBeenCalled();
      release();
      await Promise.all([first, second]);
      expect(started[1]).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await Promise.all([first, second]);
    }
  });

  it('delivers the actual auto-review risk and reason without executing a rejected call', async () => {
    const execute = vi.fn();
    const toolMap = new Map([['gpu', { ...gpuTool, execute }]]);
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as never,
      deferredActivation: {} as never,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    permissionEvaluate.mockReturnValueOnce({
      action: 'auto_review',
      risk: 'high',
      reason: 'Native mutation requires review.',
      temporaryPathRoots: [],
    } as never);
    const executor = preparedExecutor(factory, 'general', ['gpu'], 'review-owner', {
      sessionId: 'review-owner',
      turnId: 'review-turn',
      eventContext: { sessionId: 'review-owner', turnId: 'review-turn' },
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['gpu'],
        skillIntersection: null,
      } as never,
    });
    const started = vi.fn();
    const result = await executor.execute(
      {
        id: 'rejected-native',
        type: 'toolCall',
        name: 'gpu',
        arguments: { operation: 'buffer.write', args: {} },
      },
      undefined,
      undefined,
      started,
    );
    expect(result.isError).toBe(true);
    expect(result.details).toEqual({
      code: 'AUTO_REVIEW_DENIED',
      risk: 'high',
      failedChecks: [{ check: 'source-bound', remedy: 'agent' }],
      exits: ['human-approval', 'permission-mode'],
      reason: 'Native mutation requires review.',
    });
    expect(JSON.stringify(result.content)).toContain('AUTO_REVIEW_DENIED');
    expect(execute).not.toHaveBeenCalled();
    expect(started).not.toHaveBeenCalled();
  });
  it('delivers a small file audit as a durable hash-bound result to an explicitly granted reviewer', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-audit-delivery-'));
    fs.writeFileSync(path.join(root, 'session.json'), '{}');
    const resolver = new SessionArtifactResolver({
      resolveSessionPath: (id) => (id === 'audit-owner' ? root : null),
      io: new StorageIo(),
    });
    const artifactize = toolResultArtifacts.artifactizeToolResult;
    const pin = vi
      .spyOn(toolResultArtifacts, 'artifactizeToolResult')
      .mockImplementation((input) => artifactize({ ...input, resolver }));
    const original = {
      content: [{ type: 'text' as const, text: '{"bytesEqual":true}' }],
      details: {
        mode: 'audit',
        path: 'source.bin',
        bytes: 4,
        sha256: 'a'.repeat(64),
        comparison: { bytesEqual: true },
      },
    };
    try {
      const toolMap = new Map([
        [
          'read_file',
          {
            name: 'read_file',
            description: 'reader',
            parameters: { type: 'object', properties: {} },
            spec: readFileTool.spec,
            execute: vi.fn(async () => original),
          },
        ],
      ]);
      const factory = new ToolExecutorFactory({
        slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
        deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
        activeTurns: { getActiveTurn: () => null },
        tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
        toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
      });
      const result = await preparedExecutor(factory, 'general', ['read_file'], 'audit-owner', {
        effectivePlan: {
          routeCapability: TEST_ROUTE_CAPABILITY,
          toolAllowlist: ['read_file'],
          skillIntersection: null,
          activatedDeferredTools: [],
        } as never,
      }).execute({
        type: 'toolCall',
        id: 'audit-small',
        name: 'read_file',
        arguments: { path: 'source.bin', mode: 'audit', expectedHash: 'a'.repeat(64) },
      });
      const evidence = (result.details as { evidenceArtifact?: { ref: string; hash: string } })?.evidenceArtifact;
      expect(result.isError).not.toBe(true);
      expect(result.content[0]).toEqual(original.content[0]);
      expect(evidence?.ref).toBe('session://tool-outputs/audit-small.json');
      const release = grantDelegatedArtifactAccess('audit-reviewer', 'audit-owner', [evidence!.ref], [], resolver);
      try {
        const grant = resolveDelegatedArtifactRead('audit-reviewer', evidence!.ref, evidence!.hash);
        const read = readArtifactPage(resolver, grant.sessionId, evidence!.ref, { expectedHash: grant.expectedHash });
        const envelope = JSON.parse(JSON.parse(read.text!).chunks.join(''));
        expect(envelope.source).toEqual({ toolName: 'read_file', toolCallId: 'audit-small' });
        expect(envelope.details).toEqual(original.details);
        expect(() => resolveDelegatedArtifactRead('audit-reviewer', evidence!.ref, 'b'.repeat(64))).toThrow();
        expect(() => resolveDelegatedArtifactRead('audit-reviewer', 'session://tool-outputs/unlisted.json')).toThrow();
      } finally {
        release();
      }
      const ungranted = resolveDelegatedArtifactRead('ungranted-reviewer', evidence!.ref, evidence!.hash);
      expect(() =>
        readArtifactPage(resolver, ungranted.sessionId, evidence!.ref, { expectedHash: ungranted.expectedHash }),
      ).toThrow();
    } finally {
      pin.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    'delivers the actual small GPU query result to an explicitly granted reviewer (truncated=%s)',
    async (truncated) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-observation-delivery-'));
      fs.writeFileSync(path.join(root, 'session.json'), '{}');
      const resolver = new SessionArtifactResolver({
        resolveSessionPath: (id) => (id === 'probe-owner' ? root : null),
        io: new StorageIo(),
      });
      const artifactize = toolResultArtifacts.artifactizeToolResult;
      const pin = vi
        .spyOn(toolResultArtifacts, 'artifactizeToolResult')
        .mockImplementation((input) => artifactize({ ...input, resolver }));
      const original = {
        content: [{ type: 'text' as const, text: '{"focus":{"resource_id":""}}' }],
        details: {
          action: 'probe',
          cliAction: 'context',
          truncated,
          worldStateStamp: { sessionId: 'probe-owner', contextId: 'ctx', version: 3 },
        },
      };
      const execute = vi.fn(async () => original);
      try {
        const toolMap = new Map([
          [
            'gpu',
            {
              name: 'gpu',
              description: 'probe',
              parameters: { type: 'object', properties: {} },
              spec: gpuTool.spec,
              execute,
            },
          ],
        ]);
        const factory = new ToolExecutorFactory({
          slots: { getSlot: () => null } as never,
          deferredActivation: {} as never,
          activeTurns: { getActiveTurn: () => null },
          tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
          toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
        });
        const result = await preparedExecutor(factory, 'general', ['gpu'], 'probe-owner', {
          effectivePlan: {
            routeCapability: TEST_ROUTE_CAPABILITY,
            toolAllowlist: ['gpu'],
            skillIntersection: null,
            activatedDeferredTools: ['gpu'],
          } as never,
        }).execute({
          type: 'toolCall',
          id: 'context-query',
          name: 'gpu',
          arguments: { operation: 'event.search_actions', args: {} },
        });
        const evidence = (result.details as { evidenceArtifact?: { ref: string; hash: string } })?.evidenceArtifact;
        expect(execute).toHaveBeenCalledOnce();
        expect(result.content[0]).toEqual(original.content[0]);
        expect(evidence?.ref).toBe('session://tool-outputs/context-query.json');
        const release = grantDelegatedArtifactAccess('probe-reviewer', 'probe-owner', [evidence!.ref], [], resolver);
        try {
          const grant = resolveDelegatedArtifactRead('probe-reviewer', evidence!.ref, evidence!.hash);
          const read = readArtifactPage(resolver, grant.sessionId, evidence!.ref, { expectedHash: grant.expectedHash });
          const envelope = JSON.parse(JSON.parse(read.text!).chunks.join(''));
          expect(envelope.source).toEqual({ toolName: 'gpu', toolCallId: 'context-query' });
          expect(envelope.content).toEqual(original.content);
          expect(envelope.details).toEqual(original.details);
          expect(() => resolveDelegatedArtifactRead('probe-reviewer', evidence!.ref, 'b'.repeat(64))).toThrow();
        } finally {
          release();
        }
        const foreign = resolveDelegatedArtifactRead('foreign-probe-reader', evidence!.ref, evidence!.hash);
        expect(() =>
          readArtifactPage(resolver, foreign.sessionId, evidence!.ref, { expectedHash: foreign.expectedHash }),
        ).toThrow();
      } finally {
        pin.mockRestore();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('does not pin capture controls as read-only query evidence or turn a failed probe into evidence', async () => {
    const original = {
      content: [{ type: 'text' as const, text: 'capture control' }],
      details: { action: 'capture_restore' },
    };
    const execute = vi
      .fn()
      .mockResolvedValueOnce(original)
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'native failure' }], isError: true });
    const pin = vi.spyOn(toolResultArtifacts, 'artifactizeToolResult').mockImplementation((input) => input.result);
    try {
      const toolMap = new Map([
        [
          'gpu',
          {
            name: 'gpu',
            description: 'probe',
            parameters: { type: 'object', properties: {} },
            spec: gpuTool.spec,
            execute,
          },
        ],
      ]);
      const factory = new ToolExecutorFactory({
        slots: { getSlot: () => null } as never,
        deferredActivation: {} as never,
        activeTurns: { getActiveTurn: () => null },
        tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
        toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
      });
      const executor = preparedExecutor(factory, 'general', ['gpu'], 'probe-scope', {
        effectivePlan: {
          routeCapability: TEST_ROUTE_CAPABILITY,
          toolAllowlist: ['gpu'],
          skillIntersection: null,
          activatedDeferredTools: ['gpu'],
        } as never,
      });
      const control = await executor.execute({
        type: 'toolCall',
        id: 'restore',
        name: 'gpu',
        arguments: { action: 'capture_restore' },
      });
      expect(control.content).toEqual(original.content);
      expect(pin).toHaveBeenCalledWith(expect.objectContaining({ pinBelowThreshold: false }));
      pin.mockClear();
      const failed = await executor.execute({
        type: 'toolCall',
        id: 'failure',
        name: 'gpu',
        arguments: { operation: 'event.search_actions', args: {} },
      });
      expect(failed.isError).toBe(true);
      expect(pin).not.toHaveBeenCalled();
    } finally {
      pin.mockRestore();
    }
  });

  it.each(['search', 'describe', 'list'] as const)(
    'delivers a small frozen catalog %s as independently readable evidence',
    async (kind) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-discovery-delivery-'));
      fs.writeFileSync(path.join(root, 'session.json'), '{}');
      const resolver = new SessionArtifactResolver({
        resolveSessionPath: (id) => (id === 'catalog-owner' ? root : null),
        io: new StorageIo(),
      });
      const artifactize = toolResultArtifacts.artifactizeToolResult;
      const pin = vi
        .spyOn(toolResultArtifacts, 'artifactizeToolResult')
        .mockImplementation((input) => artifactize({ ...input, resolver }));
      const original = {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              fingerprint: 'a'.repeat(64),
              data:
                kind === 'search'
                  ? { matches: [{ name: 'shader_debug.start' }], total: 38, truncated: true }
                  : kind === 'describe'
                    ? { name: 'shader_debug.start', effects: ['shader_debug'], evidence_kind: null }
                    : {
                        total: 1,
                        offset: 0,
                        truncated: false,
                        next: null,
                        operations: [{ name: 'shader_debug.start', effects: ['shader_debug'] }],
                      },
            }),
          },
        ],
        details: { operation: `gpu_tool.tools.${kind}`, exitCode: 0 },
      };
      const execute = vi.fn(async () => original);
      try {
        const toolMap = new Map([
          [
            'gpu',
            {
              ...gpuTool,
              execute,
            },
          ],
        ]);
        const factory = new ToolExecutorFactory({
          slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
          deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
          activeTurns: { getActiveTurn: () => null },
          tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
          toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
        });
        const discovery =
          kind === 'search'
            ? { kind, query: 'hardware shader trace', limit: 2 }
            : kind === 'describe'
              ? { kind, operation: 'shader_debug.start' }
              : { kind, limit: 20 };
        const result = await preparedExecutor(factory, 'general', ['gpu'], 'catalog-owner', {
          effectivePlan: {
            routeCapability: TEST_ROUTE_CAPABILITY,
            toolAllowlist: ['gpu'],
            skillIntersection: null,
            activatedDeferredTools: [],
          } as never,
        }).execute({ type: 'toolCall', id: `catalog-${kind}`, name: 'gpu', arguments: { discovery } });
        const evidence = (result.details as { evidenceArtifact?: { ref: string; hash: string } })?.evidenceArtifact;
        expect(execute).toHaveBeenCalledOnce();
        expect(result.isError).not.toBe(true);
        expect(result.content[0]).toEqual(original.content[0]);
        expect(evidence?.ref).toBe(`session://tool-outputs/catalog-${kind}.json`);
        const release = grantDelegatedArtifactAccess(
          'catalog-reviewer',
          'catalog-owner',
          [evidence!.ref],
          [],
          resolver,
        );
        try {
          const grant = resolveDelegatedArtifactRead('catalog-reviewer', evidence!.ref, evidence!.hash);
          const read = readArtifactPage(resolver, grant.sessionId, evidence!.ref, { expectedHash: grant.expectedHash });
          const envelope = JSON.parse(JSON.parse(read.text!).chunks.join(''));
          expect(envelope.source).toEqual({ toolName: 'gpu', toolCallId: `catalog-${kind}` });
          expect(envelope.content).toEqual(original.content);
          expect(envelope.details).toEqual(original.details);
          expect(() => resolveDelegatedArtifactRead('catalog-reviewer', evidence!.ref, 'b'.repeat(64))).toThrow();
        } finally {
          release();
        }
        const foreign = resolveDelegatedArtifactRead('foreign-catalog-reader', evidence!.ref, evidence!.hash);
        expect(() =>
          readArtifactPage(resolver, foreign.sessionId, evidence!.ref, { expectedHash: foreign.expectedHash }),
        ).toThrow();
      } finally {
        pin.mockRestore();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('reports catalog persistence failure without inventing evidence or repeating discovery', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-discovery-quota-'));
    fs.writeFileSync(path.join(root, 'session.json'), '{}');
    const resolver = new SessionArtifactResolver({
      resolveSessionPath: (id) => (id === 'catalog-full' ? root : null),
      io: new StorageIo(),
      maxToolOutputFiles: 1,
    });
    const history = resolver.write('catalog-full', 'session://tool-outputs/history.json', '{}');
    const artifactize = toolResultArtifacts.artifactizeToolResult;
    const pin = vi
      .spyOn(toolResultArtifacts, 'artifactizeToolResult')
      .mockImplementation((input) => artifactize({ ...input, resolver }));
    const original = {
      content: [{ type: 'text' as const, text: '{"fingerprint":"frozen","data":{"matches":[]}}' }],
      details: { operation: 'gpu_tool.tools.search', exitCode: 0 },
    };
    const execute = vi.fn(async () => original);
    try {
      const toolMap = new Map([
        [
          'gpu',
          {
            ...gpuTool,
            execute,
          },
        ],
      ]);
      const factory = new ToolExecutorFactory({
        slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
        deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
        activeTurns: { getActiveTurn: () => null },
        tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
        toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
      });
      const result = await preparedExecutor(factory, 'general', ['gpu'], 'catalog-full', {
        effectivePlan: {
          routeCapability: TEST_ROUTE_CAPABILITY,
          toolAllowlist: ['gpu'],
          skillIntersection: null,
          activatedDeferredTools: [],
        } as never,
      }).execute({
        type: 'toolCall',
        id: 'catalog-overflow',
        name: 'gpu',
        arguments: { discovery: { kind: 'search', query: 'trace', limit: 2 } },
      });
      expect(execute).toHaveBeenCalledOnce();
      expect(result.isError).toBe(true);
      expect(result.content).toContainEqual(original.content[0]);
      expect(result.details).toMatchObject({
        code: 'ARTIFACT_QUOTA_EXCEEDED',
        artifactized: false,
        executionResult: { isError: false },
        originalDetails: original.details,
      });
      expect(result.details).not.toHaveProperty('evidenceArtifact');
      expect(readArtifactPage(resolver, 'catalog-full', history.uri, { expectedHash: history.hash }).hash).toBe(
        history.hash,
      );
      expect(fs.existsSync(path.join(root, 'session-artifacts', 'tool-outputs', 'catalog-overflow.json'))).toBe(false);
    } finally {
      pin.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([undefined, false, true])(
    'pins a small text read only when evidence is requested: %s',
    async (pinEvidence) => {
      const original = {
        content: [{ type: 'text' as const, text: 'Whole file: 12 bytes\nDisplayed 1 lines\n1→small diff' }],
        details: { path: 'change.diff', truncated: false },
      };
      const execute = vi.fn(async () => original);
      const pin = vi.spyOn(toolResultArtifacts, 'artifactizeToolResult').mockImplementation((input) => input.result);
      const factory = new ToolExecutorFactory({
        slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
        deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
        activeTurns: { getActiveTurn: () => null },
        tools: {
          resolveRuntimeTools: () => ({
            toolMap: new Map([
              [
                'read_file',
                {
                  name: 'read_file',
                  description: 'read text',
                  parameters: {
                    type: 'object',
                    properties: { path: { type: 'string' }, pinEvidence: { type: 'boolean' } },
                  },
                  spec: readFileTool.spec,
                  execute,
                },
              ],
            ]),
            definitions: [],
            deferredDefinitions: [],
          }),
        },
        toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
      });
      try {
        const result = await preparedExecutor(factory, 'general', ['read_file'], 'text-evidence', {
          effectivePlan: {
            routeCapability: TEST_ROUTE_CAPABILITY,
            toolAllowlist: ['read_file'],
            skillIntersection: null,
            activatedDeferredTools: [],
          } as never,
        }).execute({
          type: 'toolCall',
          id: 'small-diff',
          name: 'read_file',
          arguments: { path: 'change.diff', ...(pinEvidence === undefined ? {} : { pinEvidence }) },
        });
        expect(execute).toHaveBeenCalledOnce();
        expect(result.content).toEqual(original.content);
        expect(pin).toHaveBeenCalledWith(
          expect.objectContaining({ toolName: 'read_file', result: original, pinBelowThreshold: pinEvidence === true }),
        );
      } finally {
        pin.mockRestore();
      }
    },
  );

  it('pins main-owned context controls as durable evidence without offloading their small inline result', async () => {
    const original = {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            hostControls: {
              replayIsolation: { available: true, scope: 'gpu-agent-context', exclusive: true },
            },
          }),
        },
      ],
      details: { available: true },
    };
    const execute = vi.fn(async () => original);
    const pin = vi.spyOn(toolResultArtifacts, 'artifactizeToolResult').mockImplementation((input) => input.result);
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: {
        resolveRuntimeTools: () => ({
          toolMap: new Map([
            [
              'runtime_context',
              {
                name: 'runtime_context',
                description: 'owning context',
                parameters: { type: 'object', properties: {} },
                spec: { ...EXCLUSIVE_SPEC, presentation: { pinEvidence: () => true } },
                execute,
              },
            ],
          ]),
          definitions: [],
          deferredDefinitions: [],
        }),
      },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    try {
      const result = await preparedExecutor(factory, 'general', ['runtime_context'], 'context-evidence', {
        effectivePlan: {
          routeCapability: TEST_ROUTE_CAPABILITY,
          toolAllowlist: ['runtime_context'],
          skillIntersection: null,
          activatedDeferredTools: [],
        } as never,
      }).execute({ type: 'toolCall', id: 'owner-proof', name: 'runtime_context', arguments: {} });
      expect(result.content).toEqual(original.content);
      expect(pin).toHaveBeenCalledWith(
        expect.objectContaining({ toolName: 'runtime_context', result: original, pinBelowThreshold: true }),
      );
    } finally {
      pin.mockRestore();
    }
  });
  it('puts the registered code of a thrown AppError into the tool result details', async () => {
    const execute = vi.fn(async () => {
      throw new AppError('TASK_STATE_INVALID', 'not allowed now');
    });
    const toolMap = new Map([
      [
        'shell',
        {
          name: 'shell',
          description: 'shell',
          parameters: shellTool.parameters,
          spec: shellTool.spec,
          validateArgs: shellTool.validateArgs,
          execute,
        },
      ],
    ]);
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    const result = await preparedExecutor(factory, 'general', ['shell'], 'coded-throw', {
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['shell'],
        skillIntersection: null,
        activatedDeferredTools: [],
      } as never,
    }).execute({ type: 'toolCall', id: 'coded', name: 'shell', arguments: { command: 'echo x' } });
    expect(result.isError).toBe(true);
    expect(result.details).toEqual({ code: 'TASK_STATE_INVALID' });
  });

  it('keeps ordinary small shell stdout inline without adding catalog evidence', async () => {
    const original = { content: [{ type: 'text' as const, text: 'bounded output' }], details: { exitCode: 0 } };
    const execute = vi.fn(async () => original);
    const toolMap = new Map([
      [
        'shell',
        {
          name: 'shell',
          description: 'shell',
          parameters: shellTool.parameters,
          spec: shellTool.spec,
          validateArgs: shellTool.validateArgs,
          execute,
        },
      ],
    ]);
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    const result = await preparedExecutor(factory, 'general', ['shell'], 'plain-shell', {
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['shell'],
        skillIntersection: null,
        activatedDeferredTools: [],
      } as never,
    }).execute({ type: 'toolCall', id: 'plain-output', name: 'shell', arguments: { command: 'echo bounded' } });
    expect(execute).toHaveBeenCalledOnce();
    expect(result.content).toEqual(original.content);
    expect(result.details).toEqual(original.details);
    expect(result.isError).not.toBe(true);
  });

  it.each([
    { native: true, gpu: true, pinned: true },
    { native: false, gpu: true, pinned: false },
    { native: true, gpu: false, pinned: false },
  ])('delivers only bound native gpu failures through the artifact path: %j', async ({ native, gpu, pinned }) => {
    let nativeError: unknown;
    try {
      parseGpuNativeResult(
        {
          exitCode: 1,
          stdout: JSON.stringify({
            schema_version: '3.0.0',
            result_kind: 'mesh.get_post_transform_data',
            ok: false,
            error: {
              code: 'validation_error',
              category: 'validation',
              message: 'Invalid window',
              details: { effects_attempted: false, context_preserved: true },
            },
          }),
          stderr: '',
          duration_ms: 1,
        },
        undefined,
        'mesh.get_post_transform_data',
      );
    } catch (error) {
      nativeError = error;
    }
    const original = {
      content: [{ type: 'text' as const, text: 'qualified failure' }],
      isError: true,
      details: {
        operation: 'mesh.get_post_transform_data',
        exitCode: 1,
        mainValidation: { preservationVerified: true, leaseState: 'retained' },
      },
    };
    const failure = Object.assign(native ? (nativeError as Error) : new Error('ordinary error'), {
      deliveryResult: original,
    });
    const pin = vi.spyOn(toolResultArtifacts, 'artifactizeToolResult').mockImplementation((input) => input.result);
    const name = gpu ? 'gpu' : 'read_file';
    const execute = vi.fn(async () => {
      throw failure;
    });
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: {
        resolveRuntimeTools: () => ({
          toolMap: new Map([
            [
              name,
              {
                name,
                description: name,
                parameters: { type: 'object', properties: {} },
                spec: gpu ? gpuTool.spec : readFileTool.spec,
                execute,
              },
            ],
          ]),
          definitions: [],
          deferredDefinitions: [],
        }),
      },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    try {
      const result = await preparedExecutor(factory, 'general', [name], 'native-failure-session', {
        effectivePlan: {
          routeCapability: TEST_ROUTE_CAPABILITY,
          toolAllowlist: [name],
          skillIntersection: null,
          activatedDeferredTools: [name],
        } as never,
      }).execute({ type: 'toolCall', id: 'native-failure-call', name, arguments: {} });
      expect(execute).toHaveBeenCalledOnce();
      expect(result.isError).toBe(true);
      if (pinned) {
        expect(result.details).toEqual(original.details);
        expect(pin).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: 'native-failure-session',
            toolCallId: 'native-failure-call',
            toolName: 'gpu',
            result: original,
            pinBelowThreshold: true,
          }),
        );
      } else {
        expect(pin).not.toHaveBeenCalled();
        expect(result.details).not.toEqual(original.details);
      }
    } finally {
      pin.mockRestore();
    }
  });
  it.each([false, true])('pins interpreter output even below threshold (error=%s)', async (isError) => {
    const content = [{ type: 'text' as const, text: 'small actual output' }];
    const details = { command: 'python', exitCode: isError ? 7 : 0, exitReason: 'exit' };
    const original = isError ? toolFailure('CODE_INTERPRETER_FAILED', content, details) : { content, details };
    const pin = vi.spyOn(toolResultArtifacts, 'artifactizeToolResult').mockImplementation((input) => input.result);
    try {
      const toolMap = new Map([
        [
          'code_interpreter',
          {
            name: 'code_interpreter',
            description: 'interpreter',
            parameters: { type: 'object', properties: {} },
            spec: codeInterpreterTool.spec,
            execute: vi.fn(async (): Promise<AgentToolResult> => original),
          },
        ],
      ]);
      const factory = new ToolExecutorFactory({
        slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
        deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
        activeTurns: { getActiveTurn: () => null },
        tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
        toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
      });
      const result = await preparedExecutor(factory, 'general', ['code_interpreter'], 'interpreter-session', {
        effectivePlan: {
          routeCapability: TEST_ROUTE_CAPABILITY,
          toolAllowlist: ['code_interpreter'],
          skillIntersection: null,
          activatedDeferredTools: ['code_interpreter'],
        } as never,
      }).execute({
        type: 'toolCall',
        id: 'interpreter-call',
        name: 'code_interpreter',
        arguments: { code: 'print(1)' },
      });
      expect(result.isError).toBe(isError);
      expect(pin).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'interpreter-session',
          toolCallId: 'interpreter-call',
          toolName: 'code_interpreter',
          result: original,
          pinBelowThreshold: true,
        }),
      );
    } finally {
      pin.mockRestore();
    }
  });

  it('rejects a malformed shell request before permission review', async () => {
    const execute = vi.fn(async () => ({ content: [] }));
    const toolMap = new Map([
      [
        'shell',
        {
          name: 'shell',
          description: 'shell',
          parameters: shellTool.parameters,
          spec: shellTool.spec,
          validateArgs: shellTool.validateArgs,
          execute,
        },
      ],
    ]);
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    permissionEvaluate.mockClear();
    const result = await preparedExecutor(factory, 'ask', ['shell']).execute({
      type: 'toolCall',
      id: 'invalid-shell',
      name: 'shell',
      arguments: { command: '' },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('TOOL_SCHEMA_VIOLATION: SHELL_INPUT');
    expect(permissionEvaluate).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('shows the bounded reason for a blocking Hook in the tool diagnostic', async () => {
    const onEvent = vi.fn();
    hookTrigger.mockResolvedValueOnce([
      {
        hookId: 'custom-integrity',
        status: 'failed',
        allowed: false,
        reason: 'custom-integrity: sourceRefs[0] expectedHash must be sha256:<64 hex>',
      },
    ] as never);
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap: new Map(), definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    const result = await factory.triggerRuntimeHooks(
      'tool.before-call',
      'ask',
      {
        sessionId: 'session-a',
        eventContext: { sessionId: 'session-a' },
        onEvent,
      } as never,
      { toolName: 'investigation_write', toolCallId: 'call-invalid-hash' },
    );
    expect(result).toEqual({
      allowed: false,
      reason: 'custom-integrity: sourceRefs[0] expectedHash must be sha256:<64 hex>',
    });
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'diagnostic',
        payload: expect.objectContaining({
          code: 'hook.failed',
          toolCallId: 'call-invalid-hash',
          message: expect.stringContaining('sourceRefs[0] expectedHash must be sha256:<64 hex>'),
        }),
      }),
    );
  });

  it('emits the Hook diagnostic with the real triggering tool call ID', async () => {
    const onEvent = vi.fn();
    hookTrigger.mockResolvedValueOnce([{ hookId: 'audit', status: 'completed', allowed: true }] as never);
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap: new Map(), definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    await factory.triggerRuntimeHooks(
      'tool.after-call',
      'ask',
      {
        sessionId: 'session-a',
        eventContext: { sessionId: 'session-a' },
        onEvent,
      } as never,
      { toolName: 'shell.command', toolCallId: 'call-a' },
    );
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'diagnostic',
        payload: expect.objectContaining({ code: 'hook.completed', toolCallId: 'call-a' }),
      }),
    );
  });

  it('lets a turn read its own session artifacts without approval, and leaves a delegated child to its grant', () => {
    expect(sessionReadRootsFor('session-a')).toEqual([
      'D:/sessions/session-a/attachments',
      'D:/sessions/session-a/session-artifacts',
    ]);
    const release = grantDelegatedArtifactAccess('child-a', 'session-a', [], []);
    try {
      expect(sessionReadRootsFor('child-a')).toEqual(['D:/sessions/session-a/attachments']);
    } finally {
      release();
    }
  });

  it('skips resource lock acquisition and hook trigger when no loaded hook matches', async () => {
    hookHasMatch.mockReturnValueOnce(false);
    hookTrigger.mockClear();
    const lockSpy = vi.spyOn(toolResourceArbiter, 'runExclusive');
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap: new Map(), definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    try {
      await expect(
        factory.triggerRuntimeHooks('tool.before-call', 'ask', { sessionId: 'session-fast' } as never, {
          toolName: 'read_file',
        }),
      ).resolves.toEqual({ allowed: true });
      expect(lockSpy).not.toHaveBeenCalled();
      expect(hookTrigger).not.toHaveBeenCalled();
    } finally {
      lockSpy.mockRestore();
    }
  });

  it('serializes MCP tool execution by mcp::<poolKey> rather than locking unrelated project keys', async () => {
    hookHasMatch.mockReturnValue(false);
    const lockSpy = vi.spyOn(toolResourceArbiter, 'runExclusive');
    const executeMcp = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
    const toolMap = new Map([
      [
        'mcp__docs__search',
        {
          name: 'mcp__docs__search',
          description: 'mcp',
          parameters: { type: 'object', properties: {} },
          spec: EXCLUSIVE_SPEC,
          execute: executeMcp,
        },
      ],
    ]);
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    try {
      const result = await preparedExecutor(factory, 'ask', ['mcp__docs__search'], 'session-mcp', {
        mcpPoolKey: 'pool-a',
        effectivePlan: { activatedDeferredTools: ['mcp__docs__search'] } as never,
      }).execute({
        type: 'toolCall',
        id: 'mcp-1',
        name: 'mcp__docs__search',
        arguments: {},
      });
      expect(result.isError).not.toBe(true);
      expect(lockSpy).toHaveBeenCalledWith('mcp::pool-a', undefined, expect.any(Function));
    } finally {
      lockSpy.mockRestore();
      hookHasMatch.mockReturnValue(true);
    }
  });

  it('activateDeferredTools no-ops without activation or tools', () => {
    const activate = vi.fn();
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap: new Map(), definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    factory.activateDeferredTools([], 'sess');
    factory.activateDeferredTools(['mcp__x__y'], 'sess');
    expect(activate).not.toHaveBeenCalled();
  });

  it('activateDeferredTools injects when activation changes', () => {
    const activateDeferredTools = vi.fn();
    const activate = vi.fn(() => ({
      changed: true,
      injected: [{ name: 'mcp__x__y', description: '', parameters: { type: 'object', properties: {} } }],
    }));
    const factory = new ToolExecutorFactory({
      slots: {
        getSlot: () => ({
          activatedDeferredTools: new Set<string>(),
          agent: { activateDeferredTools },
        }),
      } as unknown as AgentSlotRegistry,
      deferredActivation: { activate } as unknown as DeferredToolActivationTracker,
      activeTurns: {
        getActiveTurn: () =>
          ({
            deferredActivation: {
              slotKey: 'slot-1',
              allDefinitions: [],
            },
          }) as never,
      },
      tools: { resolveRuntimeTools: () => ({ toolMap: new Map(), definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    factory.activateDeferredTools(['mcp__x__y'], 'sess');
    expect(activate).toHaveBeenCalled();
    expect(activateDeferredTools).toHaveBeenCalled();
  });

  it('createToolExecutor denies unknown tools via policy path', async () => {
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap: new Map(), definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => false, matchesToolAllowlist: () => true },
    });
    const executor = preparedExecutor(factory, 'ask', ['read_file']);
    const result = await executor.execute({
      type: 'toolCall',
      id: 'tc-1',
      name: 'read_file',
      arguments: {},
    });
    expect(result).toMatchObject({
      toolCallId: 'tc-1',
      isError: true,
      details: { code: 'TOOL_NOT_ALLOWED' },
    });
  });

  it('createToolExecutor denies tools listed in compiled policy', async () => {
    const toolMap = new Map([
      [
        'shell',
        {
          name: 'shell',
          description: 'shell',
          parameters: { type: 'object', properties: {} },
          spec: shellTool.spec,
          execute: vi.fn(async () => ({ content: [] })),
        },
      ],
    ]);
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    const executor = preparedExecutor(factory, 'ask', ['shell'], null, {
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['shell'],
        skillIntersection: null,
        permissionConstraints: {
          readableRoots: [],
          writableRoots: [],
          allowedCommandPrefixes: [],
          deniedCommandPrefixes: [],
        },
        policy: { deniedTools: ['shell'], limits: { maxTurns: 5 } },
        projectId: null,
        projectRootPath: null,
      } as never,
    });
    const result = await executor.execute({
      type: 'toolCall',
      id: 'tc-policy',
      name: 'shell',
      arguments: {},
    });
    expect(result.isError).toBe(true);
    expect(result.details).toEqual({ code: 'POLICY_DENIED' });
    expect(hookTrigger).toHaveBeenCalledWith(
      'permission.denied',
      expect.objectContaining({
        event: 'permission.denied',
        agentId: 'ask',
        toolName: 'shell',
      }),
    );
  });

  it('createToolExecutor denies tools outside skill intersection', async () => {
    const toolMap = new Map([
      [
        'shell',
        {
          name: 'shell',
          description: 'shell',
          parameters: { type: 'object', properties: {} },
          spec: shellTool.spec,
          execute: vi.fn(async () => ({ content: [] })),
        },
      ],
    ]);
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => false },
    });
    const executor = preparedExecutor(factory, 'ask', ['shell'], null, {
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['shell'],
        skillIntersection: ['read_file'],
        permissionConstraints: {
          readableRoots: [],
          writableRoots: [],
          allowedCommandPrefixes: [],
          deniedCommandPrefixes: [],
        },
        policy: { deniedTools: [], limits: { maxTurns: 5 } },
        projectId: null,
        projectRootPath: null,
      } as never,
    });
    const result = await executor.execute({
      type: 'toolCall',
      id: 'tc-skill',
      name: 'shell',
      arguments: {},
    });
    expect(result).toMatchObject({ isError: true, details: { code: 'SKILL_TOOL_DENIED' } });
  });

  it('activates an allowed deferred tool on its first direct call and runs it', async () => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ran' }] }));
    const activate = vi.fn(() => ({ changed: true, injected: [] }));
    const activateDeferredTools = vi.fn();
    const toolMap = new Map([
      [
        'mcp__x__y',
        {
          name: 'mcp__x__y',
          description: 'mcp',
          parameters: { type: 'object', properties: {} },
          spec: EXCLUSIVE_SPEC,
          execute,
        },
      ],
    ]);
    const factory = new ToolExecutorFactory({
      slots: {
        getSlot: () => ({
          activatedDeferredTools: new Set<string>(),
          agent: { activateDeferredTools },
        }),
      } as unknown as AgentSlotRegistry,
      deferredActivation: { activate } as unknown as DeferredToolActivationTracker,
      activeTurns: {
        getActiveTurn: () =>
          ({
            generation: 1,
            isLive: () => true,
            deferredActivation: { slotKey: 'slot-1', allDefinitions: [] },
          }) as never,
      },
      tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    const executor = preparedExecutor(factory, 'ask', ['mcp__x__y']);
    const result = await executor.execute({
      type: 'toolCall',
      id: 'tc-deferred',
      name: 'mcp__x__y',
      arguments: {},
    });
    expect(result.isError).not.toBe(true);
    expect(execute).toHaveBeenCalledOnce();
    expect(activate).toHaveBeenCalledWith(expect.objectContaining({ toolNames: ['mcp__x__y'] }));
    expect(activateDeferredTools).toHaveBeenCalledOnce();
  });

  it('executes a task tool preactivated by the frozen runtime plan', async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'created' }],
      details: { taskId: 'task-1' },
    }));
    const toolMap = new Map([
      [
        'task_create',
        {
          name: 'task_create',
          description: 'create task',
          parameters: { type: 'object', properties: {} },
          spec: EXCLUSIVE_SPEC,
          execute,
        },
      ],
    ]);
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    const executor = preparedExecutor(factory, 'plan', ['task_create'], 'session-1', {
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['task_create'],
        activatedDeferredTools: ['task_create'],
        skillIntersection: null,
        permissionConstraints: {
          readableRoots: [],
          writableRoots: [],
          allowedCommandPrefixes: [],
          deniedCommandPrefixes: [],
        },
        policy: { deniedTools: [], limits: { maxTurns: 5 } },
        projectId: null,
        projectRootPath: null,
      } as never,
    });
    const result = await executor.execute({
      type: 'toolCall',
      id: 'tc-task-create',
      name: 'task_create',
      arguments: {},
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(result.isError).not.toBe(true);
  });

  it('enforces the frozen maxToolCalls and wall-clock policy budget before execution', async () => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
    const turnCompleteExecute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'paused' }] }));
    const toolMap = new Map([
      [
        'read_file',
        {
          name: 'read_file',
          description: 'read',
          parameters: { type: 'object', properties: {} },
          spec: readFileTool.spec,
          execute,
        },
      ],
      [
        'turn_complete',
        {
          name: 'turn_complete',
          description: 'complete turn',
          parameters: { type: 'object', properties: {} },
          spec: { ...readFileTool.spec, concurrency: 'orchestration-serial' as const, exemptFromToolCallBudget: true },
          execute: turnCompleteExecute,
        },
      ],
    ]);
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    const budget = {
      toolCalls: 0,
      subagents: 0,
      childDepth: 0,
      wallStartedAt: Date.now(),
      maxToolCalls: 1,
      maxSubagents: 3,
      maxChildDepth: 3,
      maxWallTimeMs: 60_000,
    };
    const executor = preparedExecutor(factory, 'ask', ['read_file', 'turn_complete'], null, {
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['read_file', 'turn_complete'],
        skillIntersection: null,
        projectId: null,
        projectRootPath: null,
      } as never,
      policyBudget: budget,
    });
    const first = await executor.execute({ type: 'toolCall', id: 'first', name: 'read_file', arguments: {} });
    const second = await executor.execute({ type: 'toolCall', id: 'second', name: 'read_file', arguments: {} });
    const completeAtLimit = await executor.execute({
      type: 'toolCall',
      id: 'complete',
      name: 'turn_complete',
      arguments: {},
    });
    expect(first.isError).not.toBe(true);
    expect(second).toMatchObject({ isError: true, details: { code: 'POLICY_LIMIT_EXCEEDED', limit: 'maxToolCalls' } });
    expect(JSON.stringify(second.content)).toContain('all 1 tool calls are used');
    expect(completeAtLimit.isError).not.toBe(true);
    expect(execute).toHaveBeenCalledOnce();
    expect(turnCompleteExecute).toHaveBeenCalledOnce();

    const expired = { ...budget, toolCalls: 0, wallStartedAt: Date.now() - 100, maxWallTimeMs: 1 };
    const expiredExecutor = preparedExecutor(factory, 'ask', ['read_file'], null, {
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['read_file'],
        skillIntersection: null,
        projectId: null,
        projectRootPath: null,
      } as never,
      policyBudget: expired,
    });
    await expect(
      expiredExecutor.execute({ type: 'toolCall', id: 'expired', name: 'read_file', arguments: {} }),
    ).resolves.toMatchObject({
      isError: true,
      details: { code: 'POLICY_LIMIT_EXCEEDED', limit: 'maxWallTimeMs' },
    });
  });

  it('createToolExecutor runs allowed tool from map', async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'ok' }],
      details: { ok: true },
    }));
    const turnCompleteExecute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'paused' }] }));
    const toolMap = new Map([
      [
        'read_file',
        {
          name: 'read_file',
          description: 'read',
          parameters: { type: 'object', properties: {} },
          spec: readFileTool.spec,
          execute,
        },
      ],
      [
        'turn_complete',
        {
          name: 'turn_complete',
          description: 'complete turn',
          parameters: { type: 'object', properties: {} },
          spec: { ...readFileTool.spec, concurrency: 'orchestration-serial' as const, exemptFromToolCallBudget: true },
          execute: turnCompleteExecute,
        },
      ],
    ]);
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    const executor = preparedExecutor(factory, 'ask', ['read_file'], null, {
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['read_file'],
        skillIntersection: ['read_file'],
        permissionConstraints: {
          readableRoots: [],
          writableRoots: [],
          allowedCommandPrefixes: [],
          deniedCommandPrefixes: [],
        },
        policy: { deniedTools: [], limits: { maxTurns: 5 } },
        projectId: null,
        projectRootPath: null,
      } as never,
    });
    const result = await executor.execute({
      type: 'toolCall',
      id: 'tc-2',
      name: 'read_file',
      arguments: { path: 'a.txt' },
    });
    expect(execute).toHaveBeenCalled();
    expect(result.isError).not.toBe(true);
  });

  it("denies General's own replay query during approved execution before the probe runs", async () => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'events' }] }));
    const toolMap = new Map([
      [
        'gpu',
        {
          ...createGpuTool('s', 'p', {
            access: 'mutate',
            operations: 'none',
            discovery: 'full',
            actions: ['capture_restore', 'capture_recover'],
          }),
          execute,
        },
      ],
    ]);
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    const executor = preparedExecutor(factory, 'general', ['gpu'], null, {
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['gpu'],
        skillIntersection: ['gpu'],
        orchestratorOnly: true,
        permissionConstraints: {
          readableRoots: [],
          writableRoots: [],
          allowedCommandPrefixes: [],
          deniedCommandPrefixes: [],
        },
        policy: { deniedTools: [], limits: { maxTurns: 5 } },
        projectId: null,
        projectRootPath: null,
      } as never,
    });
    const result = await executor.execute({
      type: 'toolCall',
      id: 'tc-probe',
      name: 'gpu',
      arguments: { operation: 'event.search_actions', args: {} },
    });
    expect(execute).not.toHaveBeenCalled();
    expect(result).toMatchObject({ isError: true, details: { code: 'TOOL_SCHEMA_VIOLATION' } });
  });

  it('hands the replay to the user while ask_user waits and takes it back for the continuing turn', async () => {
    setGpuInteractionLock('ask-session', 'ask-turn', true);
    let lockWhileWaiting: string | null = 'unread';
    userInputRequest.mockImplementationOnce(async () => {
      lockWhileWaiting = getGpuInteractionLock('ask-session');
      return 'Opened it.';
    });
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap: new Map(), definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    const result = await factory.executeAskUserTool(
      { type: 'toolCall', id: 'ask-1', name: 'ask_user', arguments: { questions: [{ prompt: 'Open the capture?' }] } },
      'debugger',
      { sessionId: 'ask-session', turnId: 'ask-turn', eventContext: {}, onEvent: () => undefined } as never,
    );
    expect(result.isError).toBe(false);
    expect(lockWhileWaiting).toBeNull();
    expect(getGpuInteractionLock('ask-session')).toBe('agent_running');
    setGpuInteractionLock('ask-session', 'ask-turn', false);
  });

  it('keeps an open replay locked while ask_user waits', async () => {
    setGpuRuntimeContextForSession(
      'ask-open-session',
      {
        contextId: 'ask-context',
        runtimeOwner: 'gpu-agent',
        ownerLeaseId: 'ask-lease',
        backend: 'local',
        updatedAt: 1,
      },
      { projectId: null },
    );
    setGpuInteractionLock('ask-open-session', 'ask-turn', true);
    let lockWhileWaiting: string | null = 'unread';
    userInputRequest.mockImplementationOnce(async () => {
      lockWhileWaiting = getGpuInteractionLock('ask-open-session');
      return 'Event 147.';
    });
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: { resolveRuntimeTools: () => ({ toolMap: new Map(), definitions: [], deferredDefinitions: [] }) },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    await factory.executeAskUserTool(
      { type: 'toolCall', id: 'ask-2', name: 'ask_user', arguments: { questions: [{ prompt: 'Which event?' }] } },
      'debugger',
      { sessionId: 'ask-open-session', turnId: 'ask-turn', eventContext: {}, onEvent: () => undefined } as never,
    );
    expect(lockWhileWaiting).toBe('agent_running');
    setGpuInteractionLock('ask-open-session', 'ask-turn', false);
    setGpuRuntimeContextForSession('ask-open-session', null);
  });

  it('classifies concurrency and reserves a group atomically so none start on failure', () => {
    const read = {
      name: 'read_file',
      description: 'read',
      parameters: { type: 'object', properties: {} },
      spec: {
        isReadOnly: true,
        concurrency: 'shared' as const,
        isDestructive: false,
        sideEffect: 'none' as const,
        category: 'file' as const,
        requiresApproval: false,
      },
      execute: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] })),
    };
    const shell = {
      name: 'shell',
      description: 'shell',
      parameters: { type: 'object', properties: {} },
      spec: {
        isReadOnly: false,
        concurrency: 'exclusive' as const,
        isDestructive: true,
        sideEffect: 'process' as const,
        category: 'system' as const,
        requiresApproval: true,
      },
      execute: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] })),
    };
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: {
        resolveRuntimeTools: () => ({
          toolMap: new Map([
            ['read_file', read],
            ['shell', shell],
          ] as never),
          definitions: [],
          deferredDefinitions: [],
        }),
      },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    const budget = {
      toolCalls: 0,
      subagents: 0,
      childDepth: 0,
      wallStartedAt: Date.now(),
      maxToolCalls: 1,
      maxSubagents: 3,
      maxChildDepth: 3,
      maxWallTimeMs: 60_000,
    };
    const executor = preparedExecutor(factory, 'ask', ['read_file', 'shell'], null, {
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['read_file', 'shell'],
        skillIntersection: null,
        projectId: null,
        projectRootPath: null,
      } as never,
      policyBudget: budget,
    });
    expect(executor.isConcurrencySafe?.({ id: 'r1', name: 'read_file', arguments: {} })).toBe(true);
    expect(executor.isConcurrencySafe?.({ id: 's1', name: 'shell', arguments: { command: 'echo' } })).toBe(false);
    expect(
      executor.isConcurrencySafe?.({
        id: 'off',
        name: 'subagent',
        arguments: {},
      }),
    ).toBe(false); // absent tool metadata never grants concurrent dispatch
    expect(
      executor.isConcurrencySafe?.({
        id: 'live',
        name: 'subagent',
        arguments: { domainExtensions: { gpu: { requiresLease: true } } },
      }),
    ).toBe(false);
    expect(
      executor.reserveDispatchBudget?.([
        { id: 'g1', name: 'read_file', arguments: {} },
        { id: 'g2', name: 'read_file', arguments: {} },
      ]),
    ).toMatchObject({ ok: false, limit: 'maxToolCalls' });
    expect(budget.toolCalls).toBe(0);
    expect(read.execute).not.toHaveBeenCalled();
  });

  it('fail-closes a direct shell invoke for debugger even when the tool map still has shell', async () => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text', text: 'ran' }] }));
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: {
        resolveRuntimeTools: () => ({
          toolMap: new Map([
            [
              'shell',
              {
                name: 'shell',
                description: 'shell',
                parameters: { type: 'object', properties: { command: { type: 'string' } } },
                spec: shellTool.spec,
                execute,
              } as never,
            ],
          ]),
          definitions: [],
          deferredDefinitions: [],
        }),
      },
      toolPolicy: {
        isAllowedForRuntime: (agentId, toolName) => agentId !== 'debugger' || toolName !== 'shell',
        matchesToolAllowlist: () => true,
      },
    });
    const executor = preparedExecutor(factory, 'debugger', ['shell']);
    const result = await executor.execute({
      type: 'toolCall',
      id: 'tc-mission-shell',
      name: 'shell',
      arguments: { command: 'echo bypass' },
    });
    expect(result).toMatchObject({ isError: true, details: { code: 'TOOL_NOT_ALLOWED' } });
    expect(execute).not.toHaveBeenCalled();
  });

  it('injects knowledgeReadRoots only for the four read-only file tools', async () => {
    const knowledgeRoot = 'D:/Users/me/.gpu-agent/knowledge';
    const seen = new Map<string, readonly string[] | undefined>();
    const metadataRoots = new Map<string, readonly string[] | undefined>();
    const productionSpecs: Record<string, AgentToolSpec> = {
      read_file: readFileTool.spec,
      read_image: readImageTool.spec,
      glob: globTool.spec,
      grep: grepTool.spec,
      write_file: writeFileTool.spec,
      edit_file: editFileTool.spec,
      delete_file: deleteFileTool.spec,
      shell: shellTool.spec,
      code_interpreter: codeInterpreterTool.spec,
      knowledge_read: { concurrency: 'shared', isReadOnly: true, isDestructive: false, knowledgeRoots: 'reference' },
    };
    const makeTool = (name: string) => ({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
      spec: productionSpecs[name]!,
      execute: vi.fn(
        async (
          _id: string,
          _args: unknown,
          _signal?: AbortSignal,
          _onUpdate?: unknown,
          context?: { temporaryAllowedPathRoots?: readonly string[]; knowledgeReadRoots?: readonly string[] },
        ) => {
          seen.set(name, context?.temporaryAllowedPathRoots);
          metadataRoots.set(name, context?.knowledgeReadRoots);
          return { content: [{ type: 'text' as const, text: 'ok' }] };
        },
      ),
    });
    const tools = [
      'read_file',
      'read_image',
      'glob',
      'grep',
      'write_file',
      'edit_file',
      'delete_file',
      'shell',
      'code_interpreter',
      'knowledge_read',
    ].map((name) => [name, makeTool(name)] as const);
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: {
        resolveRuntimeTools: () => ({
          toolMap: new Map(tools as never),
          definitions: [],
          deferredDefinitions: [],
        }),
      },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    const executor = preparedExecutor(
      factory,
      'general',
      tools.map(([name]) => name),
      null,
      {
        effectivePlan: {
          routeCapability: TEST_ROUTE_CAPABILITY,
          toolAllowlist: tools.map(([name]) => name),
          skillIntersection: null,
          knowledgeReadRoots: [knowledgeRoot],
          activatedDeferredTools: ['knowledge_read'],
          permissionConstraints: {
            readableRoots: [],
            writableRoots: [],
            allowedCommandPrefixes: [],
            deniedCommandPrefixes: [],
          },
          policy: { deniedTools: [], limits: { maxTurns: 5 } },
          projectId: null,
          projectRootPath: 'D:/Project',
        } as never,
      },
    );
    for (const [name] of tools) {
      const result = await executor.execute({
        type: 'toolCall',
        id: `tc-${name}`,
        name,
        arguments:
          name === 'shell'
            ? { command: 'echo ok' }
            : name === 'knowledge_read'
              ? { spaceId: 'user', relativePath: 'facts/a.md' }
              : { path: 'a.txt' },
      });
      if (name === 'knowledge_read') expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    }
    for (const name of ['read_file', 'read_image', 'glob', 'grep']) {
      expect(seen.get(name)).toContain(knowledgeRoot);
    }
    for (const name of ['write_file', 'edit_file', 'delete_file', 'shell', 'code_interpreter', 'knowledge_read']) {
      expect(seen.get(name) ?? []).not.toContain(knowledgeRoot);
    }
    expect(metadataRoots.get('knowledge_read')).toEqual([knowledgeRoot]);
    for (const name of ['read_file', 'read_image', 'glob', 'grep', 'write_file', 'shell', 'code_interpreter']) {
      expect(metadataRoots.get(name)).toBeUndefined();
    }
  });

  it('executes real primitives: read_file rejects knowledge junction escape and write_file cannot use knowledge roots', async () => {
    const { mkdtemp, mkdir, writeFile, symlink, rm } = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const { readFileTool } = await import('../tools/primitives/ReadFileTool');
    const { writeFileTool } = await import('../tools/primitives/WriteFileTool');
    const userResources = await mkdtemp(path.join(os.tmpdir(), 'gpu-kn-exec-'));
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'gpu-kn-exec-ws-'));
    const knowledge = path.join(userResources, 'knowledge');
    const memory = path.join(userResources, 'memory');
    await mkdir(knowledge, { recursive: true });
    await mkdir(memory, { recursive: true });
    await writeFile(path.join(memory, 'secret.md'), 'leak', 'utf8');
    await writeFile(path.join(knowledge, 'card.md'), 'keep', 'utf8');
    const planted = path.join(knowledge, 'escape');
    let junctionReady = true;
    try {
      await symlink(memory, planted, directoryLinkType());
    } catch {
      junctionReady = false;
    }
    const factory = new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: {
        resolveRuntimeTools: () => ({
          toolMap: new Map([
            ['read_file', readFileTool],
            ['write_file', writeFileTool],
          ] as never),
          definitions: [],
          deferredDefinitions: [],
        }),
      },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
    const executor = preparedExecutor(factory, 'ask', ['read_file', 'write_file'], null, {
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['read_file', 'write_file'],
        skillIntersection: null,
        knowledgeReadRoots: [knowledge],
        permissionConstraints: {
          readableRoots: [],
          writableRoots: [],
          allowedCommandPrefixes: [],
          deniedCommandPrefixes: [],
        },
        policy: { deniedTools: [], limits: { maxTurns: 5 } },
        projectId: 'proj',
        projectRootPath: workspace,
      } as never,
    });
    try {
      if (junctionReady) {
        const readResult = await executor.execute({
          type: 'toolCall',
          id: 'tc-read-junc',
          name: 'read_file',
          arguments: { path: path.join(planted, 'secret.md') },
        });
        expect(readResult.isError).toBe(true);
        expect(JSON.stringify(readResult)).toMatch(/SYMLINK_PATH_REJECTED/);
      }
      const writeResult = await executor.execute({
        type: 'toolCall',
        id: 'tc-write-kn',
        name: 'write_file',
        arguments: { path: path.join(knowledge, 'card.md'), content: 'overwrite' },
      });
      expect(writeResult.isError).toBe(true);
      expect(JSON.stringify(writeResult)).toMatch(/超出 workspace/);
    } finally {
      await Promise.all([
        rm(userResources, { recursive: true, force: true }),
        rm(workspace, { recursive: true, force: true }),
      ]);
    }
  });
});

it('passes the frozen native vision capability into the production tool context', async () => {
  const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
  const toolMap = new Map([
    [
      'artifact_read',
      {
        name: 'artifact_read',
        description: 'read',
        parameters: { type: 'object', properties: {} },
        spec: EXCLUSIVE_SPEC,
        execute,
      },
    ],
  ]);
  const factory = new ToolExecutorFactory({
    slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
    deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
    activeTurns: { getActiveTurn: () => null },
    tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
    toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
  });
  for (const visionInputMode of ['native', 'disabled'] as const) {
    const executor = preparedExecutor(factory, 'general', ['artifact_read'], 'vision-session', {
      effectivePlan: {
        toolAllowlist: ['artifact_read'],
        skillIntersection: null,
        projectId: null,
        projectRootPath: null,
        routeCapability: { visionInputMode },
      } as never,
    });
    await executor.execute({ type: 'toolCall', id: visionInputMode, name: 'artifact_read', arguments: {} });
    expect(execute).toHaveBeenLastCalledWith(
      visionInputMode,
      {},
      undefined,
      undefined,
      expect.objectContaining({ visionInputMode }),
    );
  }
});

it('durably saves reserved cost before effects and rejects effects when durable accounting fails', async () => {
  const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
  const toolMap = new Map([
    [
      'read_file',
      {
        name: 'read_file',
        description: 'read',
        parameters: { type: 'object', properties: {} },
        spec: readFileTool.spec,
        execute,
      },
    ],
  ]);
  const factory = new ToolExecutorFactory({
    slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
    deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
    activeTurns: { getActiveTurn: () => null },
    tools: { resolveRuntimeTools: () => ({ toolMap, definitions: [], deferredDefinitions: [] }) },
    toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
  });
  const ledger = createPolicyBudgetState();
  let release!: () => void;
  const persisted: number[] = [];
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const unregister = registerPolicyBudgetObserver(ledger, async (snapshot) => {
    await gate;
    persisted.push(snapshot.toolCalls);
  });
  const executor = preparedExecutor(factory, 'general', ['read_file'], null, {
    effectivePlan: {
      routeCapability: TEST_ROUTE_CAPABILITY,
      toolAllowlist: ['read_file'],
      skillIntersection: null,
      projectId: null,
      projectRootPath: null,
    } as never,
    policyBudget: ledger,
  });
  const call = { type: 'toolCall' as const, id: 'persisted', name: 'read_file', arguments: {} };
  executor.reserveDispatchBudget?.([call]);
  const running = executor.execute(call);
  await Promise.resolve();
  expect(execute).not.toHaveBeenCalled();
  release();
  await running;
  expect(persisted).toEqual([1]);
  expect(execute).toHaveBeenCalledOnce();
  unregister();
  const fail = registerPolicyBudgetObserver(ledger, async () => {
    throw new Error('durable budget unavailable');
  });
  await expect(executor.execute({ ...call, id: 'failed-save' })).rejects.toThrow('durable budget unavailable');
  expect(execute).toHaveBeenCalledOnce();
  expect(ledger.toolCalls).toBe(2);
  fail();
});

describe('ToolExecutorFactory plan_artifact gate', () => {
  it('requires the current planning turn to settle direct Tasks before showing a review', async () => {
    const list = vi
      .spyOn(TaskRegistry.prototype, 'listExecutions')
      .mockResolvedValueOnce([
        {
          id: 'execution',
          taskId: 'planning-task',
          mode: 'direct',
          status: 'running',
          frozenPlanRef: 'turn:turn:generation:7',
        },
        {
          id: 'other',
          taskId: 'other-turn-task',
          mode: 'direct',
          status: 'running',
          frozenPlanRef: 'turn:other:generation:7',
        },
      ] as never)
      .mockResolvedValueOnce([]);
    const tasks = vi.spyOn(TaskRegistry.prototype, 'listTasks').mockResolvedValue([]);
    const write = vi
      .spyOn(planArtifactWriter, 'writeLivePlan')
      .mockReturnValue({ uri: 'session://plans/plan.md', hash: 'a'.repeat(64) } as never);
    const begin = vi
      .spyOn(planReviewStateStore, 'beginRevision')
      .mockReturnValue({ planId: 'plan', revision: 1 } as never);
    const review = vi.mocked(agentPlanReviewRequestService.request);
    review.mockClear();
    try {
      const turn = { turnId: 'turn', generation: 7, approvedPlan: null } as TurnHandle;
      const factory = createFactory(turn);
      const context = {
        sessionId: 'sess',
        turnId: 'turn',
        eventContext: { sessionId: 'sess', turnId: 'turn' },
        effectivePlan: {
          routeCapability: TEST_ROUTE_CAPABILITY,
          profileHandoffs: [{ agent: 'general', label: 'Execute', surface: 'plan-gate' }],
        },
      } as never;
      const call = {
        id: 'plan-call',
        type: 'toolCall' as const,
        name: 'plan_artifact',
        arguments: { title: 'Plan', summary: ['Work'], content: 'Work' },
      };
      const denied = await factory.executePlanArtifactTool({
        toolCall: call,
        agentId: 'debugger',
        runtimeContext: context,
      });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied.content)).toContain('PLAN_DIRECT_TASKS_UNSETTLED');
      expect(JSON.stringify(denied.content)).toContain('planning-task');
      expect(JSON.stringify(denied.content)).not.toContain('other-turn-task');
      expect(write).not.toHaveBeenCalled();
      expect(review).not.toHaveBeenCalled();

      const submitted = await factory.executePlanArtifactTool({
        toolCall: call,
        agentId: 'debugger',
        runtimeContext: context,
      });
      expect(submitted.isError).toBe(false);
      expect(write).toHaveBeenCalledTimes(1);
      expect(review).toHaveBeenCalledTimes(1);
    } finally {
      list.mockRestore();
      tasks.mockRestore();
      write.mockRestore();
      begin.mockRestore();
      review.mockClear();
    }
  });

  it('submits a live Debugger plan with its verified capture and no experimental quota', async () => {
    const captureScope = { deviceId: 'device', inputIds: ['frame'], comparisonGoal: 'Locate the first change.' };
    const investigation = {
      ...CONTRACT_OBLIGATIONS,
      mission: 'debugger' as const,
      verificationTarget: 'observed_evidence' as const,
      captureScope: {
        projectId: 'project',
        deviceId: captureScope.deviceId,
        comparisonGoal: captureScope.comparisonGoal,
        inputs: [{ inputId: 'frame', fileName: 'frame.rdc', contentSha256: 'a'.repeat(64) }],
      },
    };
    const prepare = vi.spyOn(investigationPlanning, 'prepareInvestigationPlan').mockResolvedValue(investigation);
    const write = vi
      .spyOn(planArtifactWriter, 'writeLivePlan')
      .mockReturnValue({ uri: 'session://plans/plan.md', hash: 'a'.repeat(64) } as never);
    const begin = vi
      .spyOn(planReviewStateStore, 'beginRevision')
      .mockReturnValue({ planId: 'plan', revision: 1 } as never);
    try {
      const context = {
        sessionId: 'sess',
        turnId: 'turn',
        eventContext: { sessionId: 'sess', turnId: 'turn' },
        effectivePlan: {
          routeCapability: TEST_ROUTE_CAPABILITY,
          completionContract: 'investigation-report',
          investigationMission: 'debugger',
          projectId: 'project',
          profileDelegates: [],
          profileHandoffs: [{ agent: 'general', label: 'Execute', surface: 'plan-gate' }],
        },
      } as never;
      const result = await createFactory().executePlanArtifactTool({
        toolCall: {
          id: 'plan-call',
          type: 'toolCall',
          name: 'plan_artifact',
          arguments: {
            title: 'Plan',
            summary: ['Investigate'],
            content: 'Compare candidate explanations.',
            captureScope,
            verificationTarget: 'observed_evidence',
            requiredOutputs: CONTRACT_OBLIGATIONS.requiredOutputs,
            knowledgeRetrieval: 'No case in the knowledge base matches this symptom on this device.',
          },
        },
        agentId: 'debugger',
        runtimeContext: context,
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect(prepare).toHaveBeenCalledWith(
        expect.objectContaining({
          captureScope,
          mission: 'debugger',
          verificationTarget: 'observed_evidence',
          requiredOutputs: CONTRACT_OBLIGATIONS.requiredOutputs,
        }),
      );
      expect(parseInvestigationPlanContract(write.mock.calls[0][1])).toEqual(investigation);
      expect(vi.mocked(agentPlanReviewRequestService.request).mock.calls.at(-1)?.[0].planReview).toMatchObject({
        investigationMission: 'debugger',
        verificationTarget: 'observed_evidence',
      });
      expect(vi.mocked(agentPlanReviewRequestService.request).mock.calls.at(-1)?.[0].planReview.sections).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ heading: 'Investigation execution contract' })]),
      );
    } finally {
      prepare.mockRestore();
      write.mockRestore();
      begin.mockRestore();
      vi.mocked(agentPlanReviewRequestService.request).mockClear();
    }
  });

  it('requires an investigation plan to record its knowledge retrieval after a researcher run has ended', async () => {
    const write = vi
      .spyOn(planArtifactWriter, 'writeLivePlan')
      .mockReturnValue({ uri: 'session://plans/plan.md', hash: 'a'.repeat(64) } as never);
    const begin = vi
      .spyOn(planReviewStateStore, 'beginRevision')
      .mockReturnValue({ planId: 'plan', revision: 1 } as never);
    const ended = vi.spyOn(delegationTraceStore, 'endedDelegationProfiles').mockReturnValue(new Set());
    const submit = (extra: Record<string, unknown>) =>
      createFactory().executePlanArtifactTool({
        toolCall: {
          id: 'plan-call',
          type: 'toolCall',
          name: 'plan_artifact',
          arguments: {
            title: 'Plan',
            summary: ['Investigate'],
            content: 'Explain the frame.\n\n## Execution references\n\n- anchor event 3029',
            requiredOutputs: CONTRACT_OBLIGATIONS.requiredOutputs,
            ...extra,
          },
        },
        agentId: 'debugger',
        runtimeContext: {
          sessionId: 'sess',
          turnId: 'turn',
          eventContext: { sessionId: 'sess', turnId: 'turn' },
          effectivePlan: {
            routeCapability: TEST_ROUTE_CAPABILITY,
            completionContract: 'investigation-report',
            investigationMission: 'debugger',
            investigationDeliverables: [],
            profileDelegates: ['general', 'researcher', 'executor'],
            profileHandoffs: [{ agent: 'general', label: 'Execute', surface: 'plan-gate' }],
          },
        } as never,
      });
    try {
      const missing = await submit({});
      expect(missing.isError).toBe(true);
      expect(missing.details).toEqual({ code: 'PLAN_KNOWLEDGE_RETRIEVAL_MISSING' });

      const notSearched = await submit({ knowledgeRetrieval: 'Two matching cases.' });
      expect(notSearched.details).toEqual({ code: 'PLAN_KNOWLEDGE_RETRIEVAL_MISSING' });
      expect(JSON.stringify(notSearched.content)).toContain('researcher');
      expect(write).not.toHaveBeenCalled();

      ended.mockReturnValue(new Set(['researcher']));
      const accepted = await submit({ knowledgeRetrieval: 'The search failed; no case could be read.' });
      expect(accepted.isError, JSON.stringify(accepted.content)).toBe(false);
      const markdown = write.mock.calls.at(-1)![1];
      expect(markdown).toMatch(
        /## (历史知识|Knowledge)\n\nThe search failed; no case could be read\.\n\n## Execution references/u,
      );
    } finally {
      write.mockRestore();
      begin.mockRestore();
      ended.mockRestore();
      vi.mocked(agentPlanReviewRequestService.request).mockClear();
    }
  });

  it('freezes the deliverables a Mission declares or the settings require into the reviewed plan', async () => {
    const write = vi
      .spyOn(planArtifactWriter, 'writeLivePlan')
      .mockReturnValue({ uri: 'session://plans/plan.md', hash: 'a'.repeat(64) } as never);
    const begin = vi
      .spyOn(planReviewStateStore, 'beginRevision')
      .mockReturnValue({ planId: 'plan', revision: 1 } as never);
    const submit = (investigationDeliverables: string[], extra: Record<string, unknown>) =>
      createFactory().executePlanArtifactTool({
        toolCall: {
          id: 'plan-call',
          type: 'toolCall',
          name: 'plan_artifact',
          arguments: {
            title: 'Plan',
            summary: ['Investigate'],
            content: 'Explain the frame.',
            requiredOutputs: CONTRACT_OBLIGATIONS.requiredOutputs,
            knowledgeRetrieval: 'No case in the knowledge base matches this frame.',
            ...extra,
          },
        },
        agentId: 'analyzer',
        runtimeContext: {
          sessionId: 'sess',
          turnId: 'turn',
          eventContext: { sessionId: 'sess', turnId: 'turn' },
          effectivePlan: {
            routeCapability: TEST_ROUTE_CAPABILITY,
            completionContract: 'investigation-report',
            investigationMission: 'analyzer',
            investigationDeliverables,
            profileDelegates: [],
            profileHandoffs: [{ agent: 'general', label: 'Execute', surface: 'plan-gate' }],
          },
        } as never,
      });
    try {
      for (const [required, extra] of [
        [[], { deliverables: ['visual_report'] }],
        [['visual_report'], {}],
      ] as const) {
        const result = await submit([...required], extra);
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect(parseInvestigationPlanContract(write.mock.calls.at(-1)![1])).toEqual({
          ...CONTRACT_OBLIGATIONS,
          mission: 'analyzer',
          deliverables: ['visual_report'],
        });
        expect(vi.mocked(agentPlanReviewRequestService.request).mock.calls.at(-1)?.[0].planReview).toMatchObject({
          deliverables: ['visual_report'],
        });
      }
      expect((await submit([], { deliverables: ['slides'] })).isError).toBe(true);
      const unowed = await submit([], { requiredOutputs: undefined });
      expect(unowed.isError).toBe(true);
      expect(JSON.stringify(unowed.content)).toContain('PLAN_INVESTIGATION_INVALID: requiredOutputs');
    } finally {
      write.mockRestore();
      begin.mockRestore();
      vi.mocked(agentPlanReviewRequestService.request).mockClear();
    }
  });

  it('retains the typed cancellation cause in the terminal receipt without treating normal failures as aborts', async () => {
    const write = vi
      .spyOn(planArtifactWriter, 'writeLivePlan')
      .mockReturnValue({ uri: 'session://plans/plan.md', hash: 'a'.repeat(64) } as never);
    const begin = vi
      .spyOn(planReviewStateStore, 'beginRevision')
      .mockReturnValue({ planId: 'plan', revision: 1 } as never);
    try {
      const context = {
        sessionId: 'sess',
        turnId: 'turn',
        eventContext: { sessionId: 'sess', turnId: 'turn' },
        effectivePlan: {
          routeCapability: TEST_ROUTE_CAPABILITY,
          profileHandoffs: [{ agent: 'general', label: 'Execute', surface: 'plan-gate' }],
        },
      } as never;
      for (const name of ['AbortError', 'Error']) {
        const error = new Error('review did not complete');
        error.name = name;
        vi.mocked(agentPlanReviewRequestService.request).mockRejectedValueOnce(error);
        const result = await createFactory().executePlanArtifactTool({
          toolCall: {
            id: 'call',
            type: 'toolCall',
            name: 'plan_artifact',
            arguments: { title: 'Plan', summary: ['Work'], content: 'Work' },
          },
          agentId: 'debugger',
          runtimeContext: context,
        });
        expect(result.isError).toBe(true);
        expect(result.details).toEqual(
          name === 'AbortError' ? { code: 'TOOL_CANCELLED', reason: 'abort' } : { code: 'TOOL_EXECUTION_FAILED' },
        );
      }
    } finally {
      write.mockRestore();
      begin.mockRestore();
    }
  });

  it('offers the declared handoff captions and their translations on the plan gate', async () => {
    const write = vi
      .spyOn(planArtifactWriter, 'writeLivePlan')
      .mockReturnValue({ uri: 'session://plans/plan.md', hash: 'a'.repeat(64) } as never);
    const begin = vi
      .spyOn(planReviewStateStore, 'beginRevision')
      .mockReturnValue({ planId: 'plan', revision: 1 } as never);
    try {
      const value = await createFactory().executePlanArtifactTool({
        toolCall: {
          id: 'plan-call',
          type: 'toolCall',
          name: 'plan_artifact',
          arguments: { title: 'Plan', summary: ['Work'], content: '## Work\nAnalyze.' },
        },
        agentId: 'debugger',
        runtimeContext: {
          sessionId: 'sess',
          turnId: 'turn',
          eventContext: { sessionId: 'sess', turnId: 'turn' },
          effectivePlan: {
            routeCapability: TEST_ROUTE_CAPABILITY,
            profileHandoffs: [
              { agent: 'general', label: 'Execute', labelTranslations: { 'zh-CN': '执行' }, surface: 'plan-gate' },
            ],
          },
        } as never,
      });
      expect(value.isError, JSON.stringify(value.content)).toBe(false);
      expect(vi.mocked(agentPlanReviewRequestService.request).mock.calls.at(-1)?.[0].planReview.handoffOptions).toEqual(
        [{ agent: 'general', label: 'Execute', labelTranslations: { 'zh-CN': '执行' } }],
      );
    } finally {
      write.mockRestore();
      begin.mockRestore();
      vi.mocked(agentPlanReviewRequestService.request).mockClear();
    }
  });

  const planTool = {
    name: 'plan_artifact',
    description: 'plan',
    parameters: { type: 'object', properties: {} },
    spec: { ...EXCLUSIVE_SPEC, interaction: 'plan-review' as const },
    execute: async () => ({ content: [{ type: 'text' as const, text: 'stub' }] }),
  };

  function createFactory(turn: TurnHandle | null = null) {
    return new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => turn },
      tools: {
        resolveRuntimeTools: () => ({
          toolMap: new Map([['plan_artifact', planTool]]),
          definitions: [],
          deferredDefinitions: [],
        }),
      },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
  }

  it('fails closed when the profile has no continue handoff', async () => {
    const executor = preparedExecutor(createFactory(), 'debugger', ['plan_artifact'], 'sess', {
      sessionId: 'sess',
      turnId: 'turn-1',
      eventContext: { sessionId: 'sess', requestId: 'req-1' },
      effectivePlan: {
        routeCapability: TEST_ROUTE_CAPABILITY,
        toolAllowlist: ['plan_artifact'],
        skillIntersection: ['plan_artifact'],
        activatedDeferredTools: ['plan_artifact'],
        profileHandoffs: [{ agent: 'general', label: 'Execute', prompt: 'go', surface: 'hidden' }],
        projectId: null,
        projectRootPath: null,
      },
    } as never);
    const result = await executor.execute({
      type: 'toolCall',
      id: 'tc-plan',
      name: 'plan_artifact',
      arguments: { title: 'Plan', summary: ['Goal'], content: '## Goal\nFind it.' },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/PLAN_REVIEW_NO_HANDOFF/);
  });
});

it('keeps private file-read state across turns and agent switches, isolates and releases scopes', async () => {
  const seen: Set<string>[] = [];
  const tool = {
    name: 'read_file',
    description: 'read',
    parameters: { type: 'object', properties: {} },
    spec: readFileTool.spec,
    execute: async (
      _id: string,
      _args: unknown,
      _signal: unknown,
      _update: unknown,
      context?: import('../agent/AgentTool').ToolExecutionContext,
    ) => {
      seen.push(context!.successfulFileReads!);
      return { content: [{ type: 'text' as const, text: 'ok' }] };
    },
  };
  const make = () =>
    new ToolExecutorFactory({
      slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
      deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
      activeTurns: { getActiveTurn: () => null },
      tools: {
        resolveRuntimeTools: () => ({
          toolMap: new Map([['read_file', tool]]),
          definitions: [],
          deferredDefinitions: [],
        }),
      },
      toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
    });
  const factory = make();
  const run = async (session: string, agent = 'general', owner = factory) => {
    const executor = preparedExecutor(owner, agent, ['read_file'], session);
    const result = await executor.execute({
      type: 'toolCall',
      id: 'read-' + seen.length,
      name: 'read_file',
      arguments: {},
    });
    expect(result.isError).not.toBe(true);
    return seen.at(-1)!;
  };
  const first = await run('a');
  first.add('realpath');
  expect(await run('a', 'analyzer')).toBe(first);
  expect((await run('b')).has('realpath')).toBe(false);
  const child = await run('a::subagent::child');
  child.add('child-path');
  expect(child).not.toBe(first);
  factory.releaseSession('a');
  expect((await run('a')).size).toBe(0);
  expect((await run('a::subagent::child')).size).toBe(0);
  expect((await run('a', 'general', make())).size).toBe(0);
});

function preparedExecutor(
  factory: ToolExecutorFactory,
  ...args: Parameters<ToolExecutorFactory['createToolExecutor']>
) {
  const [agent, tools, session, context] = args;
  return factory.createToolExecutor(agent, tools, session, {
    ...context,
    effectivePlan: {
      toolAllowlist: tools,
      routeCapability: TEST_ROUTE_CAPABILITY,
      ...context?.effectivePlan,
      permissionConstraints: context?.effectivePlan?.permissionConstraints ?? {
        readableRoots: [],
        writableRoots: [],
        allowedCommandPrefixes: [],
        deniedCommandPrefixes: [],
      },
    },
  } as never);
}

it('reauthorizes prepared parent/child executors after a global mode switch without repeating their hooks or reserved dispatch', async () => {
  let release!: () => void;
  let entered!: () => void;
  let queued!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    queued = resolve;
  });
  runtimePermissionStateService.commitMode('full-access');
  approvalRequest.mockClear();
  const observed: string[] = [];
  permissionEvaluate.mockImplementation(((input: {
    permissionState: { mode: string };
    permissionConstraints: unknown;
  }) => {
    observed.push(input.permissionState.mode);
    expect(input.permissionConstraints).toEqual({
      readableRoots: [],
      writableRoots: [],
      allowedCommandPrefixes: [],
      deniedCommandPrefixes: [],
    });
    return {
      action: input.permissionState.mode === 'full-access' ? 'allow' : 'ask_user',
      risk: 'medium',
      temporaryPathRoots: [],
    };
  }) as never);
  const execute = vi.fn(async (id: string) => {
    if (id === 'parent') {
      entered();
      await hold;
    }
    return { content: [] };
  });
  const factory = new ToolExecutorFactory({
    slots: { getSlot: () => null } as never,
    deferredActivation: {} as never,
    activeTurns: { getActiveTurn: () => null },
    tools: {
      resolveRuntimeTools: () => ({
        toolMap: new Map([['shell', { ...shellTool, execute }]]),
        definitions: [],
        deferredDefinitions: [],
      }),
    },
    toolPolicy: { isAllowedForRuntime: () => true, matchesToolAllowlist: () => true },
  });
  const hook = vi.spyOn(factory, 'triggerRuntimeHooks').mockImplementation(async (event) => {
    if (event === 'tool.before-call' && execute.mock.calls.length === 1) queued();
    return { allowed: true };
  });
  const ledger = createPolicyBudgetState({
    maxToolCalls: 2,
    maxWallTimeMs: Number.MAX_SAFE_INTEGER,
    maxSubagents: 1,
    maxChildDepth: 1,
  });
  const context = {
    sessionId: 'owner',
    turnId: 'turn',
    projectRootPath: 'D:/permission-owner',
    eventContext: { sessionId: 'owner', turnId: 'turn' },
    policyBudget: ledger,
  };
  const parent = preparedExecutor(factory, 'general', ['shell'], 'owner', context);
  const child = preparedExecutor(factory, 'general', ['shell'], 'owner::subagent::child', {
    ...context,
    sessionId: 'owner::subagent::child',
  });
  const calls = ['parent', 'child'].map((id) => ({
    type: 'toolCall' as const,
    id,
    name: 'shell',
    arguments: { command: 'Write-Output test' },
  }));
  expect(parent.reserveDispatchBudget?.([calls[0]]).ok).toBe(true);
  expect(child.reserveDispatchBudget?.([calls[1]]).ok).toBe(true);
  const running = parent.execute(calls[0]);
  await started;
  const childRun = child.execute(calls[1]);
  try {
    await waiting;
    runtimePermissionStateService.commitMode('default');
    release();
    await Promise.all([running, childRun]);
    expect(observed).toEqual(['full-access', 'full-access', 'default']);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(approvalRequest).toHaveBeenCalledOnce();
    expect(hook.mock.calls.filter(([event]) => event === 'tool.before-call')).toHaveLength(2);
    expect(ledger.toolCalls).toBe(2);
  } finally {
    release();
    await Promise.allSettled([running, childRun]);
    permissionEvaluate.mockReturnValue({ action: 'allow', temporaryPathRoots: [] });
  }
});
