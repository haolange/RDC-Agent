/**
 * Executor delegation against a controlled RDC-Tool sample: the built-in Executor profile receives a delegated lease
 * through SubagentRunner, freezes its child binding from that lease, runs native `shell.rdc` operations serially on the
 * borrowed replay, and hands the replay back. Receipts live with the root session's replay incarnation, so the parent
 * reverts what the child left applied; an exit that is not confirmed isolates the parent.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RDC_CLI_INVOKER } from '@shared/constants/appSettingsDefaults';
import { SessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';
import { delegatedArtifactReferences } from '../../sessions/artifacts/DelegatedArtifactAccess';
import { shellInvocationService } from '../../tools/ShellInvocationService';
import {
  createPolicyBudgetState,
  createSubagentBudgetState,
  type TurnHandle,
} from '../../agent-runtime/orchestration/TurnCoordinator';
import { wireSubagentRunner } from '../subagentRunnerDoubles';
import { executeRdcShell } from '../../rdc/executeRdcShell';
import { readRdcHostControls } from '../../rdc/RdcHostControls';
import { setRdcInteractionLock } from '../../rdc/RdcOperationCoordinator';
import { freezeRdcTurnBinding } from '../../rdc/RdcTurnBindings';
import {
  outstandingInterventions,
  RdcExecutionReceipts,
  receiptsForReplay,
  rdcExecutionReceipts,
} from '../../rdc/RdcExecutionReceipts';
import {
  assertRdcContextLeaseOwnership,
  clearRdcContextLeases,
  getRdcContextLease,
  setRdcRuntimeContextForSession,
} from '../../rdc/RdcRuntimeContextRegistry';
import type { ToolExecutionContext } from '../../agent-runtime/agent/AgentTool';
import type { DelegationCapsule } from '../../agent-runtime/orchestration/delegationCapsule';
import type { RdcOperationDefinition } from '../../rdc/RdcOperationCatalog';

const native = vi.hoisted(() => ({
  execute: vi.fn(),
  observe: vi.fn(async () => undefined),
  receipts: null as import('../../rdc/RdcExecutionReceipts').RdcExecutionReceipts | null,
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
vi.mock('../../rdc/RdcCliInvokerService', () => ({ rdcCliInvokerService: { executeCLI: native.execute } }));
vi.mock('../../rdc/RdcSessionService', () => ({ rdcSessionService: { observeAgentOperation: native.observe } }));
vi.mock('../../rdc/RdcExecutionReceipts', async (original) => ({
  ...(await original<typeof import('../../rdc/RdcExecutionReceipts')>()),
  rdcExecutionReceipts: {
    prepare: () => native.receipts!.prepare(),
    write: (...args: Parameters<RdcExecutionReceipts['write']>) => native.receipts!.write(...args),
    list: (sessionId: string) => native.receipts!.list(sessionId),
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
  evidenceKind: RdcOperationDefinition['evidence_kind'],
  properties: Record<string, unknown> = {},
): RdcOperationDefinition => ({
  name,
  namespace: name.split('.')[1]!,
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
  execution_budget: budget,
});
const catalog = [
  replayOperation('rd.perf.get_event_durations', ['replay_position'], 'measurement'),
  replayOperation('rd.shader.replace_constant', ['shader_replacement'], 'intervention', {
    expected_source_hash: { type: 'string' },
  }),
  replayOperation('rd.shader.revert_replacement', ['shader_replacement'], 'rollback', {
    replacement_id: { type: 'string' },
  }),
];
const cli = { ...DEFAULT_RDC_CLI_INVOKER, enabled: true, command: 'controlled-rdc' };
const SOURCE_HASH = 'a'.repeat(64);

/** The controlled RDC-Tool sample: each operation answers with the canonical envelope it publishes. */
function answer(operation: string, args: Record<string, unknown>) {
  const data =
    operation === 'rd.perf.get_event_durations'
      ? { event_durations: [{ event_id: 11, duration_us: 2 }] }
      : operation === 'rd.shader.replace_constant'
        ? {
            replacement_id: 'replacement-1',
            status: 'applied',
            resolved_event_id: 11,
            replacement: { replacement_id: 'replacement-1', status: 'applied' },
          }
        : { replacement_id: args.replacement_id, reverted: true };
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
    domainExtensions: { rdc: { requiresLease: true } },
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
    rdcBinding: freezeRdcTurnBinding(cli, catalog, assertRdcContextLeaseOwnership({ sessionId, projectId: PROJECT })),
  };
}

async function delegate(
  childTurn: (childSessionId: string, excludeRdcLeaseTools?: boolean) => Promise<string>,
  parent: { agentId: string; accessCeiling: 'full' | 'read-only' } = { agentId: 'general', accessCeiling: 'full' },
) {
  const runner = wireSubagentRunner({
    sendProfileMessage: async (agentId, _content, options) => {
      expect(agentId).toBe('executor');
      return childTurn(options!.sessionId!, options!.excludeRdcLeaseTools);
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
  native.receipts = new RdcExecutionReceipts(resolver, () => 'controlled-signing-key');
  native.execute.mockReset();
  native.execute.mockImplementation(async (_command: string, args: string[]) =>
    answer(args[0]!, JSON.parse(args[2]!) as Record<string, unknown>),
  );
  native.observe.mockClear();
  setRdcRuntimeContextForSession(
    ROOT,
    {
      contextId: CONTEXT,
      runtimeOwner: 'rdc-agent',
      ownerLeaseId: 'root-lease',
      backend: 'local',
      replaySessionId: REPLAY,
      captureFileId: CAPTURE,
      updatedAt: Date.now(),
    },
    { projectId: PROJECT },
  );
  setRdcInteractionLock(ROOT, ROOT_TURN, true);
});
afterEach(() => {
  setRdcInteractionLock(ROOT, ROOT_TURN, false);
  clearRdcContextLeases();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

describe('Executor delegation on a controlled RDC sample', () => {
  it('runs native operations on the borrowed replay and leaves its signed change for the parent to revert', async () => {
    const rootLease = getRdcContextLease(ROOT)!;
    const result = await delegate(async (child, excludeRdcLeaseTools) => {
      expect(excludeRdcLeaseTools).toBe(false);
      expect(assertRdcContextLeaseOwnership({ sessionId: ROOT, projectId: PROJECT })).toBeNull();
      const context = executionContext(child, 'executor-turn', 'executor');
      expect(context.rdcBinding!.identity).toMatchObject({ ownerSessionId: child, delegatedFrom: ROOT });
      const controls = readRdcHostControls(
        {
          sessionId: child,
          projectId: PROJECT,
          contextId: CONTEXT,
          leaseVersion: context.rdcBinding!.identity!.version,
        },
        context,
      );
      expect(controls).toMatchObject({ replayIsolation: { available: true, turnId: 'executor-turn' } });
      const run = (operation: string, args: Record<string, unknown>, call: string) =>
        executeRdcShell({ operation, args, experimentId: 'experiment' }, call, undefined, context);
      const baseline = await run('rd.perf.get_event_durations', {}, 'baseline');
      const change = await run('rd.shader.replace_constant', { expected_source_hash: SOURCE_HASH }, 'intervention');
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
    expect(assertRdcContextLeaseOwnership({ sessionId: ROOT, projectId: PROJECT })?.version).toBe(rootLease.version);
    const parent = executionContext(ROOT, ROOT_TURN, 'general');
    const pending = outstandingInterventions(receiptsForReplay(rdcExecutionReceipts, parent.rdcBinding!.identity!));
    expect(pending.map((receipt) => receipt.evidence)).toEqual([
      { kind: 'intervention', replacementId: 'replacement-1' },
    ]);
    await executeRdcShell(
      {
        operation: 'rd.shader.revert_replacement',
        args: { replacement_id: 'replacement-1' },
        experimentId: 'experiment',
      },
      'rollback',
      undefined,
      parent,
    );
    expect(outstandingInterventions(receiptsForReplay(rdcExecutionReceipts, parent.rdcBinding!.identity!))).toEqual([]);
    expect(native.execute.mock.calls.map((call) => (call[1] as string[])[0])).toEqual([
      'rd.perf.get_event_durations',
      'rd.shader.replace_constant',
      'rd.shader.revert_replacement',
    ]);
  });

  it("lends a planning Mission's replay to a read-only Executor that observes but cannot run native operations", async () => {
    const rootLease = getRdcContextLease(ROOT)!;
    const result = await delegate(
      async (child, excludeRdcLeaseTools) => {
        expect(excludeRdcLeaseTools).toBe(false);
        expect(assertRdcContextLeaseOwnership({ sessionId: ROOT, projectId: PROJECT })).toBeNull();
        const context = executionContext(child, 'executor-turn', 'executor');
        expect(context.rdcBinding!.identity).toMatchObject({ ownerSessionId: child, delegatedFrom: ROOT });
        await expect(
          executeRdcShell({ operation: 'rd.perf.get_event_durations', args: {} }, 'read', undefined, {
            ...context,
            accessCeiling: 'read-only',
          }),
        ).rejects.toMatchObject({ code: 'RDC_EXECUTION_DENIED' });
        return 'observed the open capture';
      },
      { agentId: 'debugger', accessCeiling: 'read-only' },
    );

    expect(result).toMatchObject({ status: 'complete', text: 'observed the open capture' });
    expect(native.execute).not.toHaveBeenCalled();
    expect(assertRdcContextLeaseOwnership({ sessionId: ROOT, projectId: PROJECT })?.version).toBe(rootLease.version);
  });

  it('isolates the parent replay when the child exit is not confirmed', async () => {
    vi.spyOn(shellInvocationService, 'hasUnconfirmedProcesses').mockReturnValue(true);
    const result = await delegate(async (child) => {
      await executeRdcShell(
        { operation: 'rd.perf.get_event_durations', args: {} },
        'read',
        undefined,
        executionContext(child, 'executor-turn', 'executor'),
      );
      return 'read once';
    });
    expect(result).toMatchObject({ status: 'complete', text: 'read once' });
    expect(assertRdcContextLeaseOwnership({ sessionId: ROOT, projectId: PROJECT })).toBeNull();
    expect(getRdcContextLease(ROOT)?.quarantineCause).toMatchObject({ code: 'RDC_RECOVERY_CHILD_EXIT_UNCONFIRMED' });
  });
});
