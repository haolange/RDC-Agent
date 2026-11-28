import { describe, expect, it } from 'vitest';
import {
  decideAdmission,
  type AdmissionRequest,
  type AdmissionTurn,
} from '../agent-runtime/permissions/PermissionAdmission';
import { createRdcAdmissionAdapter, type RdcAdmissionHost } from './rdcAdmission';
import { freezeRdcTurnBinding } from './RdcTurnBindings';
import type { RdcExecutionReceipt } from './RdcExecutionReceipts';
import type { RdcOperationDefinition } from './RdcOperationCatalog';
import type { ToolExecutionContext } from '../agent-runtime/agent/AgentTool';

const replacement: RdcOperationDefinition = {
  name: 'rd.shader.edit_and_replace',
  namespace: 'rd.shader',
  description: 'Replace a shader in the replay.',
  input_schema: {
    type: 'object',
    properties: { event_id: { type: 'integer' }, stage: { type: 'string' }, expected_source_hash: { type: 'string' } },
  },
  scope: 'replay',
  effects: ['shader_replacement', 'replay_position', 'artifact_write'],
  evidence_kind: 'intervention',
  path_inputs: [],
  execution_budget: null,
  prerequisites: [],
} as unknown as RdcOperationDefinition;
const revert = {
  ...replacement,
  name: 'rd.shader.revert_replacement',
  effects: ['shader_replacement', 'replay_position'],
  evidence_kind: 'rollback',
} as RdcOperationDefinition;

const lease = {
  ownerSessionId: 'session',
  contextId: 'context',
  version: 3,
  runtimeContext: { replaySessionId: 'replay' },
};
function context(definitions: RdcOperationDefinition[] = [replacement, revert]): ToolExecutionContext {
  return {
    sessionId: 'session',
    projectId: 'project',
    turnId: 'turn',
    agentId: 'general',
    captureControl: { coversBoundReplay: () => true },
    accessCeiling: 'full',
    rdcBinding: freezeRdcTurnBinding(
      { enabled: true, command: 'tool', argsPrefix: [], noProgressTimeoutMs: 60_000 } as never,
      definitions as never,
      lease,
    ),
  } as unknown as ToolExecutionContext;
}
const baselineReceipt = {
  experimentId: 'experiment',
  contextId: 'context',
  leaseVersion: 3,
  replaySessionId: 'replay',
  evidence: { kind: 'measurement' },
} as RdcExecutionReceipt;
function host(receipts: RdcExecutionReceipt[] = [baselineReceipt], exclusive = true): RdcAdmissionHost {
  return {
    receipts: { list: () => receipts },
    replayIsolation: () =>
      (exclusive ? { available: true } : { available: false, reason: 'not held' }) as ReturnType<
        RdcAdmissionHost['replayIsolation']
      >,
  };
}
const turn: AdmissionTurn = {
  sessionId: 'session',
  projectId: 'project',
  turnId: 'turn',
  agentId: 'general',
  accessCeiling: 'full',
  captureScope: {
    projectId: 'project',
    deviceId: 'device',
    comparisonGoal: 'Find the bad write.',
    inputs: [{ inputId: 'capture-a', fileName: 'a.rdc', contentSha256: 'f'.repeat(64) }],
  },
  captureReadiness: () => ({ state: 'ready' }),
};
const shell = { spec: { capture: { nativeOperation: (args: Record<string, unknown>) => args.rdc !== undefined } } };
const probe = {
  spec: {
    capture: {
      replayLifecycle: (args: Record<string, unknown>) =>
        ['capture_select', 'capture_restore', 'capture_recover'].includes(String(args.action)) ? args.action : null,
    },
  },
};
function shaderRequest(args: Record<string, unknown>, experimentId?: string, ctx = context()): AdmissionRequest {
  return {
    decision: { action: 'auto_review', risk: 'medium', reason: 'Shader change', temporaryPathRoots: [] },
    toolCall: {
      id: 'call',
      name: 'shell',
      arguments: { rdc: { operation: replacement.name, args, ...(experimentId ? { experimentId } : {}) } },
    },
    tool: shell,
    executionContext: ctx,
  } as unknown as AdmissionRequest;
}
function lifecycleRequest(args: Record<string, unknown>): AdmissionRequest {
  return {
    decision: { action: 'auto_review', risk: 'medium', reason: 'Replay change', temporaryPathRoots: [] },
    toolCall: { id: 'call', name: 'rdc_probe', arguments: args },
    tool: probe,
  } as unknown as AdmissionRequest;
}
const route = (assessment: ReturnType<ReturnType<typeof createRdcAdmissionAdapter>>) =>
  decideAdmission(assessment, 'medium', 'review');
const boundArgs = { stage: 'ps', event_id: 1248, expected_source_hash: 'a'.repeat(64) };

describe('shader replacement facts', () => {
  it('checks the same scoped or ordinary replay by tool, independently of the selected target', () => {
    const adapter = createRdcAdmissionAdapter(host());
    for (const captureScope of [null, turn.captureScope]) {
      for (const event_id of [42, 53]) {
        expect(
          route(adapter(shaderRequest({ ...boundArgs, event_id }, 'experiment'), { ...turn, captureScope })),
        ).toMatchObject({ route: 'rule', verdict: { verdict: 'allow' } });
      }
    }
  });

  it.each([
    ['an unbound source', { stage: 'ps' }, 'experiment', host(), context(), ['source-bound']],
    ['no experiment baseline', boundArgs, undefined, host(), context(), ['baseline-recorded']],
    [
      'a baseline from another replay',
      boundArgs,
      'experiment',
      host([{ ...baselineReceipt, leaseVersion: 2 }]),
      context(),
      ['baseline-recorded'],
    ],
    ['no rollback in the catalog', boundArgs, 'experiment', host(), context([replacement]), ['rollback-available']],
    [
      'a replay not exclusively held',
      boundArgs,
      'experiment',
      host([baselineReceipt], false),
      context(),
      ['identity-current'],
    ],
  ] as const)('refuses by rule, without the model, for %s', (_name, args, experimentId, admissionHost, ctx, checks) => {
    expect(
      route(
        createRdcAdmissionAdapter(admissionHost)(shaderRequest(args, experimentId, ctx), {
          ...turn,
          captureScope: null,
        }),
      ),
    ).toMatchObject({ route: 'rule', verdict: { verdict: 'deny', failedChecks: checks } });
  });

  it('leaves non-intervention native operations and non-native tools to the existing review', () => {
    const read = { ...replacement, name: 'rd.texture.get_data', effects: ['replay_position'], evidence_kind: null };
    const ctx = context([read as RdcOperationDefinition, revert]);
    const request = shaderRequest(boundArgs, 'experiment', ctx);
    (request.toolCall.arguments.rdc as Record<string, unknown>).operation = read.name;
    expect(createRdcAdmissionAdapter(host())(request, turn)).toBeNull();
    const edit = {
      ...request,
      toolCall: { id: 'edit', name: 'edit_file', arguments: { path: 'a.txt' } },
      tool: { spec: {} },
    } as unknown as AdmissionRequest;
    expect(createRdcAdmissionAdapter(host())(edit, turn)).toBeNull();
  });
});

describe('replay lifecycle facts', () => {
  const adapter = createRdcAdmissionAdapter(host());
  it('admits returning to a signed entry without deriving permission to select another input', () => {
    const owner = { ...turn, captureScope: null };
    expect(route(adapter(lifecycleRequest({ action: 'capture_restore' }), owner))).toMatchObject({
      route: 'rule',
      verdict: { verdict: 'allow' },
    });
    expect(route(adapter(lifecycleRequest({ action: 'capture_select', inputId: 'capture-a' }), owner))).toMatchObject({
      route: 'rule',
      verdict: { verdict: 'deny', failedChecks: ['authorized'] },
    });
  });
  it("admits selecting a scoped input and restoring the signed entry by the plan's capture scope", () => {
    expect(route(adapter(lifecycleRequest({ action: 'capture_select', inputId: 'capture-a' }), turn))).toMatchObject({
      route: 'rule',
      verdict: { verdict: 'allow' },
    });
    expect(route(adapter(lifecycleRequest({ action: 'capture_restore' }), turn))).toMatchObject({
      route: 'rule',
      verdict: { verdict: 'allow' },
    });
  });

  it('refuses an input outside the scope by rule', () => {
    expect(route(adapter(lifecycleRequest({ action: 'capture_select', inputId: 'capture-b' }), turn))).toMatchObject({
      route: 'rule',
      verdict: { verdict: 'deny', failedChecks: ['target-matches'] },
    });
  });

  it('reads the capture readiness: a quarantine admits only the recovery, and nothing goes to the model', () => {
    const isolated: AdmissionTurn = {
      ...turn,
      captureReadiness: () => ({ state: 'blocked', code: 'RDC_CONTEXT_QUARANTINED', exit: 'agent-recover' }),
    };
    expect(route(adapter(lifecycleRequest({ action: 'capture_recover' }), isolated))).toMatchObject({
      route: 'rule',
      verdict: { verdict: 'allow' },
    });
    expect(route(adapter(lifecycleRequest({ action: 'capture_restore' }), isolated))).toMatchObject({
      route: 'rule',
      verdict: { verdict: 'deny', failedChecks: ['identity-current'] },
    });
    const unscoped: AdmissionTurn = { ...turn, captureScope: null, captureReadiness: () => null };
    expect(route(adapter(lifecycleRequest({ action: 'capture_recover' }), unscoped))).toMatchObject({
      route: 'rule',
      verdict: { verdict: 'deny', failedChecks: ['authorized', 'identity-current'] },
    });
  });
});

describe('current replay guards', () => {
  const applied = {
    ...baselineReceipt,
    operation: replacement.name,
    experimentId: 'previous',
    completedAt: 5,
    evidence: { kind: 'intervention', replacementId: 'r1' },
  } as RdcExecutionReceipt;
  const reverted = {
    ...applied,
    startedAt: 6,
    completedAt: 7,
    evidence: { kind: 'rollback', replacementId: 'r1' },
  } as RdcExecutionReceipt;

  it.each([
    ['outstanding change from another experiment', [applied]],
    ['rollback on another lease', [applied, { ...reverted, leaseVersion: 2 }]],
    ['rollback credited to the wrong experiment', [applied, { ...reverted, experimentId: 'other' }]],
  ] as const)('blocks another intervention with an %s', (_reason, receipts) => {
    expect(
      route(
        createRdcAdmissionAdapter(host([baselineReceipt, ...receipts]))(shaderRequest(boundArgs, 'experiment'), turn),
      ),
    ).toMatchObject({ verdict: { verdict: 'deny', failedChecks: ['prior-reverted'] } });
  });

  it('admits a new change after the outstanding change is reverted on the same replay', () => {
    expect(
      route(
        createRdcAdmissionAdapter(host([baselineReceipt, applied, reverted]))(
          shaderRequest(boundArgs, 'experiment'),
          turn,
        ),
      ),
    ).toMatchObject({ verdict: { verdict: 'allow' } });
  });

  it('requires a clean baseline when the only measurement was taken under an earlier intervention', () => {
    const underChange = { ...baselineReceipt, startedAt: 5, completedAt: 6 };
    expect(
      route(
        createRdcAdmissionAdapter(host([applied, underChange, reverted]))(shaderRequest(boundArgs, 'experiment'), turn),
      ),
    ).toMatchObject({ verdict: { verdict: 'deny', failedChecks: ['baseline-recorded'] } });
  });

  it('requires a permitted rollback and a matching capture when a controller manages it', () => {
    const request = shaderRequest(boundArgs, 'experiment');
    expect(
      route(createRdcAdmissionAdapter(host())({ ...request, isToolDenied: (name) => name === revert.name }, turn)),
    ).toMatchObject({ verdict: { verdict: 'deny', failedChecks: ['rollback-available'] } });
    const ctx = context();
    ctx.captureControl = { coversBoundReplay: () => false } as unknown as ToolExecutionContext['captureControl'];
    expect(route(createRdcAdmissionAdapter(host())(shaderRequest(boundArgs, 'experiment', ctx), turn))).toMatchObject({
      verdict: { verdict: 'deny', failedChecks: ['identity-current'] },
    });
  });
});
