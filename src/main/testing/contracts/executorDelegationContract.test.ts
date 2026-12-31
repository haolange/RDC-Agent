/**
 * Executor delegation against a controlled GPU Tool sample: the built-in Executor profile receives a delegated lease
 * through SubagentRunner, freezes its child binding from that lease, runs native `gpu` operations serially on the
 * borrowed replay, and hands the replay back. Receipts live with the root session's replay incarnation, so the parent
 * reverts what the child left applied; an exit that is not confirmed isolates the parent. A read-only Executor lent a
 * planning Mission's replay observes it through `gpu`, which returns the replay to its entry event.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_GPU_CLI_INVOKER } from '@shared/constants/appSettingsDefaults';
import { SessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';
import { delegatedArtifactReferences } from '../../sessions/artifacts/DelegatedArtifactAccess';
import { shellInvocationService } from '../../tools/ShellInvocationService';
import {
  createPolicyBudgetState,
  createSubagentBudgetState,
  type TurnHandle,
} from '../../agent-runtime/orchestration/TurnCoordinator';
import { wireSubagentRunner } from '../subagentRunnerDoubles';
import { createGpuTool } from '../../agent-runtime/orchestration/GpuTool';
import { executeGpuOperation } from '../../gpu-tool/executeGpuOperation';
import { readGpuHostControls } from '../../gpu-tool/GpuHostControls';
import { setGpuInteractionLock } from '../../gpu-tool/GpuOperationCoordinator';
import { freezeGpuTurnBinding } from '../../gpu-tool/GpuTurnBindings';
import {
  outstandingInterventions,
  GpuExecutionReceipts,
  receiptsForReplay,
  gpuExecutionReceipts,
} from '../../gpu-tool/GpuExecutionReceipts';
import {
  assertGpuContextLeaseOwnership,
  clearGpuContextLeases,
  getGpuContextLease,
  setGpuRuntimeContextForSession,
} from '../../gpu-tool/GpuRuntimeContextRegistry';
import { CAPTURE_SHA256_FIXTURE, eventMetricResult } from '../gpuMetricFixtures';
import type { ToolExecutionContext } from '../../agent-runtime/agent/AgentTool';
import type { DelegationCapsule } from '../../agent-runtime/orchestration/delegationCapsule';
import type { GpuOperationDefinition } from '../../gpu-tool/GpuOperationCatalog';

const native = vi.hoisted(() => ({
  activeEvent: 11,
  replacements: [] as string[],
  execute: vi.fn(),
  observe: vi.fn(async () => undefined),
  receipts: null as import('../../gpu-tool/GpuExecutionReceipts').GpuExecutionReceipts | null,
}));

vi.mock('electron', () => ({
  BrowserWindow: class {
    static getAllWindows() {
      return [];
    }
  },
  app: { getPath: () => process.env.TEMP ?? process.env.TMP ?? process.cwd(), getAppPath: () => process.cwd() },
}));
vi.mock('../../settings/settings-core/SettingsService', () => ({
  settingsService: { providerConnections: { get: () => undefined, list: () => [] }, agentDefinitions: () => [] },
}));
vi.mock('../../settings/provider-catalog/EffectiveModelResolver', () => ({
  resolveEffectiveModel: (providerId: string, modelId: string) => ({
    providerId,
    modelId,
    enabled: true,
    availability: 'available',
    selection: { pickerVisibility: 'primary' },
  }),
}));
// The shipped Executor profile, as the manifest service resolves it once a model is assigned in Settings.
vi.mock('../../settings/agent-manifests/AgentManifestService', async () => {
  const fs = await import('node:fs');
  const nodePath = await import('node:path');
  const { parseAgentMarkdownStrict } = await import('../../settings/agent-manifests/agentManifestParse');
  const file = nodePath.join(process.cwd(), 'resources/agent-runtime/agents/executor.agent.md');
  const parsed = parseAgentMarkdownStrict(fs.readFileSync(file, 'utf8'), file, 'executor', 't', true);
  if (!parsed.ok) throw new Error(parsed.reason);
  const executor = {
    ...parsed.definition,
    compiledRoute: { agentId: 'executor', providerId: 'controlled', modelId: 'executor-model' },
  };
  return { agentManifestService: { getEffectiveProfiles: () => [executor] } };
});
vi.mock('../../gpu-tool/GpuCliInvokerService', () => ({ gpuCliInvokerService: { executeCLI: native.execute } }));
vi.mock('../../gpu-tool/GpuSessionService', () => ({ gpuSessionService: { observeAgentOperation: native.observe } }));
vi.mock('../../agent-runtime/attachments/ToolImagePreviewStore', () => ({
  recordToolImagePreview: async (input: { fileName: string; mimeType: string }) => ({
    previewId: 'preview',
    fileName: input.fileName,
    mimeType: input.mimeType,
  }),
}));
vi.mock('../../gpu-tool/GpuExecutionReceipts', async (original) => ({
  ...(await original<typeof import('../../gpu-tool/GpuExecutionReceipts')>()),
  gpuExecutionReceipts: {
    prepare: () => native.receipts!.prepare(),
    write: (...args: Parameters<GpuExecutionReceipts['write']>) => native.receipts!.write(...args),
    list: (sessionId: string) => native.receipts!.list(sessionId),
    listEach: (sessionId: string) => native.receipts!.listEach(sessionId),
  },
}));

const ROOT = 'root-session';
const PROJECT = 'project';
const ROOT_TURN = 'root-turn';
const CONTEXT = 'owned-context';
const REPLAY = 'native-replay';
const CAPTURE = 'native-capture';
const processIdentity = {
  status: 'available',
  daemon: { pid: 31, start_generation: 'windows-filetime:100' },
  worker: { pid: 32, start_generation: 'windows-filetime:200' },
};
const budget = {
  rule: 'no_progress',
  default_no_progress_ms: 300_000,
  min_no_progress_ms: 30_000,
  max_no_progress_ms: 3_600_000,
} as const;
const replayOperation = (
  name: string,
  effects: string[],
  evidenceKind: GpuOperationDefinition['evidence_kind'],
  properties: Record<string, unknown> = {},
): GpuOperationDefinition => ({
  name,
  namespace: name.split('.')[0]!,
  description: name,
  input_schema: {
    type: 'object',
    properties: { session_id: { type: 'string' }, ...properties },
    required: ['session_id', ...Object.keys(properties)],
    additionalProperties: false,
  },
  scope: 'replay',
  effects,
  evidence_kind: evidenceKind,
  path_inputs: [],
  prerequisites: [{ requires: 'session_id' }],
  backends: ['renderdoc'],
  execution_budget: budget,
});
const catalog = [
  replayOperation('metric.get_event_durations', ['replay_position'], 'measurement'),
  replayOperation('shader.replace_constant', ['shader_replacement'], 'intervention', {
    expected_source_hash: { type: 'string' },
  }),
  replayOperation('shader.revert_replacement', ['shader_replacement'], 'rollback', {
    replacement_id: { type: 'string' },
  }),
  replayOperation('shader_debug.pixel_history', ['replay_position'], null, {
    x: { type: 'integer' },
    y: { type: 'integer' },
  }),
  replayOperation('event.set_active', ['replay_position'], null, { event_id: { type: 'integer' } }),
  {
    ...replayOperation('export.texture', ['replay_position', 'artifact_write'], 'measurement', {
      texture_id: { type: 'string' },
      output_path: { type: 'string' },
    }),
    path_inputs: [{ name: 'output_path', access: 'write' }],
  },
];
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const cli = { ...DEFAULT_GPU_CLI_INVOKER, enabled: true, command: 'controlled-gpu' };
const SOURCE_HASH = 'a'.repeat(64);

/** Observations the controlled sample answers: pixel history selects the event it reads, an export writes its file. */
function observation(operation: string, args: Record<string, unknown>): Record<string, unknown> | undefined {
  if (operation === 'shader_debug.pixel_history') {
    native.activeEvent = 40;
    return { modifications: [{ event_id: 40, passed: true }] };
  }
  if (operation === 'event.set_active') {
    native.activeEvent = Number(args.event_id);
    return { active_event_id: native.activeEvent };
  }
  if (operation === 'export.texture') {
    writeFileSync(String(args.output_path), ONE_PIXEL_PNG);
    return { saved_path: args.output_path };
  }
  return undefined;
}

/** The controlled GPU Tool sample: each operation answers with the canonical envelope it publishes. */
function answer(operation: string, args: Record<string, unknown>) {
  const data =
    observation(operation, args) ??
    (operation === 'session.get_context'
      ? {
          context_id: CONTEXT,
          current_session_id: REPLAY,
          runtime: { active_event_id: native.activeEvent },
          sessions: [{ session_id: REPLAY, capture_file_id: CAPTURE, shader_replacements: [] }],
        }
      : operation === 'metric.get_event_durations'
        ? eventMetricResult({
            durations: [[11, 2]],
            replacementIds: native.replacements,
          })
        : operation === 'shader.replace_constant'
          ? ((native.replacements = ['replacement-1']),
            {
              replacement_id: 'replacement-1',
              status: 'applied',
              resolved_event_id: 11,
              replacement: { replacement_id: 'replacement-1', status: 'applied' },
            })
          : ((native.replacements = []), { replacement_id: args.replacement_id, reverted: true }));
  return {
    exitCode: 0,
    stdout: JSON.stringify({ ok: true, result_kind: operation, meta: { process_identity: processIdentity }, data }),
  };
}

function capsule(): DelegationCapsule {
  return {
    goal: 'Measure, apply and keep one replay intervention for the parent to settle',
    task: 'run the delegated experiment steps',
    acceptedFacts: [],
    negativePaths: [],
    scope: 'the borrowed replay',
    hypotheses: [],
    challengeRefs: [],
    stopConditions: [],
    requiredSkillIds: [],
    inputArtifactRefs: [],
    outputRequirements: 'Return the signed receipts',
    budget: { maxToolCalls: 8, maxWallTimeMs: 60_000 },
    domainExtensions: { gpu: { requiresLease: true } },
  };
}

function rootTurn(): TurnHandle {
  return {
    turnId: ROOT_TURN,
    subagentBudget: createSubagentBudgetState(),
    signal: new AbortController().signal,
    policyBudget: createPolicyBudgetState(),
    generation: 1,
    isLive: () => true,
    registerProducer: () => () => undefined,
    eventSink: { sessionId: ROOT, projectId: PROJECT, onEvent: () => undefined },
  } as unknown as TurnHandle;
}

/** What prepareTurnContext freezes for a turn: the binding of whichever scope holds the lease. */
function executionContext(sessionId: string, turnId: string, agentId: string): ToolExecutionContext {
  return {
    workspaceRoot: '/project',
    projectRootPath: '/project',
    projectId: PROJECT,
    sessionId,
    turnId,
    agentId,
    gpuBinding: freezeGpuTurnBinding(cli, catalog, assertGpuContextLeaseOwnership({ sessionId, projectId: PROJECT })),
  };
}

async function delegate(
  childTurn: (childSessionId: string, excludeGpuLeaseTools?: boolean) => Promise<string>,
  parent: { agentId: string; accessCeiling: 'full' | 'read-only' } = { agentId: 'general', accessCeiling: 'full' },
) {
  const runner = wireSubagentRunner({
    sendProfileMessage: async (agentId, _content, options) => {
      expect(agentId).toBe('executor');
      return childTurn(options!.sessionId!, options!.excludeGpuLeaseTools);
    },
    systemPromptForAgent: () => 'controlled',
    getActiveTurn: () => null,
  });
  return runner.runSubagent({
    parentAgentId: parent.agentId,
    parentAccessCeiling: parent.accessCeiling,
    parentToolCallId: 'root-subagent-call',
    targetProfile: 'executor',
    capsule: capsule(),
    parentSessionId: ROOT,
    projectId: PROJECT,
    parentTurn: rootTurn(),
  });
}

let directory = '';
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'executor-delegation-'));
  const resolver = new SessionArtifactResolver({ resolveSessionPath: (id) => (id === ROOT ? directory : null) });
  native.receipts = new GpuExecutionReceipts(resolver, () => 'controlled-signing-key');
  native.activeEvent = 11;
  native.replacements = [];
  native.execute.mockReset();
  native.execute.mockImplementation(async (_command: string, args: string[]) =>
    answer(args[0]!, JSON.parse(args[2]!) as Record<string, unknown>),
  );
  native.observe.mockClear();
  setGpuRuntimeContextForSession(
    ROOT,
    {
      contextId: CONTEXT,
      runtimeOwner: 'gpu-agent',
      ownerLeaseId: 'root-lease',
      backend: 'local',
      replaySessionId: REPLAY,
      captureFileId: CAPTURE,
      captureSha256: CAPTURE_SHA256_FIXTURE,
      updatedAt: Date.now(),
    },
    { projectId: PROJECT },
  );
  setGpuInteractionLock(ROOT, ROOT_TURN, true);
});
afterEach(() => {
  setGpuInteractionLock(ROOT, ROOT_TURN, false);
  clearGpuContextLeases();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

describe('Executor delegation on a controlled GPU sample', () => {
  it('runs native operations on the borrowed replay and leaves its signed change for the parent to revert', async () => {
    const rootLease = getGpuContextLease(ROOT)!;
    const result = await delegate(async (child, excludeGpuLeaseTools) => {
      expect(excludeGpuLeaseTools).toBe(false);
      expect(assertGpuContextLeaseOwnership({ sessionId: ROOT, projectId: PROJECT })).toBeNull();
      const context = executionContext(child, 'executor-turn', 'executor');
      expect(context.gpuBinding!.identity).toMatchObject({ ownerSessionId: child, delegatedFrom: ROOT });
      const controls = readGpuHostControls(
        {
          sessionId: child,
          projectId: PROJECT,
          contextId: CONTEXT,
          leaseVersion: context.gpuBinding!.identity!.version,
        },
        context,
      );
      expect(controls).toMatchObject({ replayIsolation: { available: true, turnId: 'executor-turn' } });
      const run = async (operation: string, args: Record<string, unknown>, call: string) => {
        const result = await executeGpuOperation(
          { operation, args, experimentId: 'experiment' },
          call,
          undefined,
          context,
        );
        if (result.isError) throw new Error(result.details.code);
        return result;
      };
      const baseline = await run('metric.get_event_durations', {}, 'baseline');
      expect(baseline.details!.replayState).toEqual({ activeReplacements: [] });
      const change = await run('shader.replace_constant', { expected_source_hash: SOURCE_HASH }, 'intervention');
      const granted = delegatedArtifactReferences(child)!.map((ref) => ref.uri);
      expect(granted).toEqual(expect.arrayContaining([baseline.details!.receipt!.uri, change.details!.receipt!.uri]));
      return 'applied one change';
    });

    expect(result).toMatchObject({ status: 'complete', text: 'applied one change' });
    const executorReceipts = native.receipts!.list(ROOT);
    expect(executorReceipts).toHaveLength(2);
    expect(executorReceipts.every((receipt) => receipt.leaseVersion === rootLease.version)).toBe(true);
    expect(executorReceipts.every((receipt) => receipt.turnId === 'executor-turn')).toBe(true);
    expect(native.observe).toHaveBeenCalledWith(
      { sessionId: ROOT, projectId: PROJECT },
      expect.any(String),
      expect.any(String),
      expect.anything(),
      true,
    );

    // The replay returns unchanged in identity; the parent sees the change the child left and reverts it.
    expect(assertGpuContextLeaseOwnership({ sessionId: ROOT, projectId: PROJECT })?.version).toBe(rootLease.version);
    const parent = executionContext(ROOT, ROOT_TURN, 'general');
    const pending = outstandingInterventions(receiptsForReplay(gpuExecutionReceipts, parent.gpuBinding!.identity!));
    expect(pending.map((receipt) => receipt.evidence)).toEqual([
      { kind: 'intervention', replacementId: 'replacement-1' },
    ]);
    const rollback = await executeGpuOperation(
      {
        operation: 'shader.revert_replacement',
        args: { replacement_id: 'replacement-1' },
        experimentId: 'experiment',
      },
      'rollback',
      undefined,
      parent,
    );
    // Every output says which signed replacement was in effect when the call began.
    expect(rollback.details!.replayState).toEqual({
      activeReplacements: [{ replacementId: 'replacement-1', experimentId: 'experiment' }],
    });
    expect(outstandingInterventions(receiptsForReplay(gpuExecutionReceipts, parent.gpuBinding!.identity!))).toEqual([]);
    expect(native.execute.mock.calls.map((call) => (call[1] as string[])[0])).toEqual([
      'session.get_context',
      'metric.get_event_durations',
      'shader.replace_constant',
      'shader.revert_replacement',
    ]);
  });

  it("lends a planning Mission's replay to a read-only Executor that observes but cannot run native operations", async () => {
    const rootLease = getGpuContextLease(ROOT)!;
    const result = await delegate(
      async (child, excludeGpuLeaseTools) => {
        expect(excludeGpuLeaseTools).toBe(false);
        expect(assertGpuContextLeaseOwnership({ sessionId: ROOT, projectId: PROJECT })).toBeNull();
        const context = executionContext(child, 'executor-turn', 'executor');
        expect(context.gpuBinding!.identity).toMatchObject({ ownerSessionId: child, delegatedFrom: ROOT });
        await expect(
          executeGpuOperation({ operation: 'metric.get_event_durations', args: {} }, 'read', undefined, {
            ...context,
            accessCeiling: 'read-only',
          }),
        ).rejects.toMatchObject({ code: 'GPU_EXECUTION_DENIED' });
        return 'observed the open capture';
      },
      { agentId: 'debugger', accessCeiling: 'read-only' },
    );

    expect(result).toMatchObject({ status: 'complete', text: 'observed the open capture' });
    expect(native.execute).not.toHaveBeenCalled();
    expect(assertGpuContextLeaseOwnership({ sessionId: ROOT, projectId: PROJECT })?.version).toBe(rootLease.version);
  });

  it('lets the read-only Executor observe the lent replay through gpu and returns it to its entry event', async () => {
    const rootLease = getGpuContextLease(ROOT)!;
    const result = await delegate(
      async (child) => {
        const context = {
          ...executionContext(child, 'executor-turn', 'executor'),
          accessCeiling: 'read-only' as const,
          visionInputMode: 'native' as const,
        };
        const probe = createGpuTool(child, PROJECT, {
          access: 'observe',
          operations: 'observe',
          discovery: 'observe',
          actions: ['preview_status'],
        });
        const observe = (operation: string, args: Record<string, unknown>, call: string) =>
          probe.execute(call, { operation, args }, undefined, undefined, context);
        const history = await observe('shader_debug.pixel_history', { x: 4, y: 2 }, 'history');
        expect(history.isError).not.toBe(true);
        expect(native.activeEvent).toBe(11);
        const texture = await observe('export.texture', { texture_id: 'albedo' }, 'texture');
        expect(texture.content[1]).toEqual({
          type: 'image',
          data: ONE_PIXEL_PNG.toString('base64'),
          mimeType: 'image/png',
        });
        return 'observed the lent replay';
      },
      { agentId: 'debugger', accessCeiling: 'read-only' },
    );

    expect(result).toMatchObject({ status: 'complete', text: 'observed the lent replay' });
    expect(native.execute.mock.calls.map((call) => (call[1] as string[])[0])).toContain('event.set_active');
    expect(native.observe).not.toHaveBeenCalled();
    expect(native.receipts!.list(ROOT)).toEqual([]);
    expect(assertGpuContextLeaseOwnership({ sessionId: ROOT, projectId: PROJECT })?.version).toBe(rootLease.version);
  });

  it('isolates the parent replay when the child exit is not confirmed', async () => {
    vi.spyOn(shellInvocationService, 'hasUnconfirmedProcesses').mockReturnValue(true);
    const result = await delegate(async (child) => {
      await executeGpuOperation(
        { operation: 'metric.get_event_durations', args: {} },
        'read',
        undefined,
        executionContext(child, 'executor-turn', 'executor'),
      );
      return 'read once';
    });
    expect(result).toMatchObject({ status: 'complete', text: 'read once' });
    expect(assertGpuContextLeaseOwnership({ sessionId: ROOT, projectId: PROJECT })).toBeNull();
    expect(getGpuContextLease(ROOT)?.quarantineCause).toMatchObject({ code: 'GPU_RECOVERY_CHILD_EXIT_UNCONFIRMED' });
  });
});
