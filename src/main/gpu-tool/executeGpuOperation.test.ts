import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_GPU_CLI_INVOKER } from '@shared/constants/appSettingsDefaults';
import { CAPTURE_SHA256_FIXTURE, eventMetricResult } from '../testing/gpuMetricFixtures';
import { createGpuTool } from '../agent-runtime/orchestration/GpuTool';
import { SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';
import { artifactizeToolResult } from '../agent-runtime/tools/ToolResultArtifactizer';
import { readArtifactPage } from '../testing/readArtifactPage';
import { freezeGpuTurnBinding } from './GpuTurnBindings';
import { gpuDigest, type GpuOperationDefinition } from './GpuOperationCatalog';
import * as GpuOperationPolicy from './GpuOperationPolicy';
import { executeGpuOperation } from './executeGpuOperation';
import { GpuOperationInputSchema } from './GpuToolInput';
import { verifyRollbackIdentity } from './GpuValidatedEvidence';
import type { ToolExecutionContext } from '../agent-runtime/agent/AgentTool';
const mock = vi.hoisted(() => ({
  execute: vi.fn(),
  lease: vi.fn(),
  retainedLease: vi.fn(),
  prepare: vi.fn(),
  write: vi.fn(),
  list: vi.fn(() => []),
  quarantine: vi.fn(),
  observe: vi.fn(),
}));
vi.mock('./GpuSessionService', () => ({ gpuSessionService: { observeAgentOperation: mock.observe } }));
vi.mock('./GpuCliInvokerService', () => ({ gpuCliInvokerService: { executeCLI: mock.execute } }));
vi.mock('./GpuRuntimeContextRegistry', () => ({
  assertGpuContextLeaseOwnership: mock.lease,
  getGpuContextLease: mock.retainedLease,
  registerGpuFault: mock.quarantine,
}));
vi.mock('./GpuExecutionReceipts', async (importOriginal) => {
  const original = await importOriginal<typeof import('./GpuExecutionReceipts')>();
  return {
    ...original,
    gpuExecutionReceipts: { prepare: mock.prepare, write: mock.write, list: mock.list, listEach: () => [] },
  };
});
const definition: GpuOperationDefinition = {
  name: 'metric.get_event_durations',
  namespace: 'perf',
  description: 'Measure event durations',
  input_schema: {
    type: 'object',
    properties: { session_id: { type: 'string' } },
    required: ['session_id'],
    additionalProperties: false,
  },
  scope: 'replay',
  effects: ['replay_position'],
  evidence_kind: 'measurement',
  path_inputs: [],
  prerequisites: [{ requires: 'session_id' }],
  backends: ['renderdoc'],
  execution_budget: {
    rule: 'no_progress',
    default_no_progress_ms: 300_000,
    min_no_progress_ms: 30_000,
    max_no_progress_ms: 3_600_000,
  },
};
const context: ToolExecutionContext = {
  workspaceRoot: '/project',
  projectRootPath: '/project',
  projectId: 'project',
  sessionId: 'session',
  turnId: 'turn',
  agentId: 'general',
  gpuBinding: freezeGpuTurnBinding(
    { ...DEFAULT_GPU_CLI_INVOKER, enabled: true, command: 'native-gpu', env: { FROZEN: 'yes' } },
    [definition],
    {
      contextId: 'owned-context',
      version: 7,
      ownerSessionId: 'session',
      runtimeContext: {
        replaySessionId: 'native-replay',
        captureFileId: 'native-capture',
        captureSha256: CAPTURE_SHA256_FIXTURE,
      },
    },
  ),
};
const lease = {
  contextId: 'owned-context',
  version: 7,
  ownerProjectId: 'project',
  ownerSessionId: 'session',
  runtimeContext: {
    replaySessionId: 'native-replay',
    captureFileId: 'native-capture',
    captureSha256: CAPTURE_SHA256_FIXTURE,
  },
};
const input = { operation: 'metric.get_event_durations', args: {}, experimentId: 'experiment' };
const processIdentity = {
  status: 'available',
  daemon: { pid: 31, start_generation: 'windows-filetime:100' },
  worker: { pid: 32, start_generation: 'windows-filetime:200' },
};
const editEntrySnapshot = {
  exitCode: 0,
  stdout: JSON.stringify({
    ok: true,
    result_kind: 'session.get_context',
    meta: { process_identity: processIdentity },
    data: {
      context_id: lease.contextId,
      current_session_id: 'native-replay',
      runtime: { active_event_id: 11 },
      sessions: [{ session_id: 'native-replay', capture_file_id: 'native-capture', shader_replacements: [] }],
    },
  }),
};
/** Unqueued replay reads answer with the entry snapshot; every other unqueued call with the measured result. */
const defaultNativeAnswer = (_command: string, args: string[]) =>
  Promise.resolve(
    args[0] === 'session.get_context'
      ? editEntrySnapshot
      : {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            result_kind: input.operation,
            meta: { process_identity: processIdentity },
            data: eventMetricResult({ durations: [[11, 2e-6]] }),
          }),
        },
  );
beforeEach(() => {
  vi.clearAllMocks();
  mock.execute.mockReset();
  mock.lease.mockReset();
  mock.lease.mockReturnValue(lease);
  mock.retainedLease.mockReturnValue(null);
  mock.execute.mockImplementation(defaultNativeAnswer);
  mock.write.mockReturnValue({ uri: 'session://tool-outputs/receipt.json', expectedHash: 'sha256:abc' });
});

it('enumerates the complete frozen capability surface in hash-bound pages without native effects', async () => {
  expect(GpuOperationInputSchema.parse({ discovery: { kind: 'list' } })).toEqual({
    discovery: { kind: 'list', limit: 20 },
  });
  for (const discovery of [
    { kind: 'list', query: 'hidden' },
    { kind: 'list', limit: 21 },
    { kind: 'list', cursor: { offset: -1, fingerprint: 'a'.repeat(64) } },
    { kind: 'list', cursor: { offset: 0, fingerprint: 'invalid' } },
  ]) {
    expect(() => GpuOperationInputSchema.parse({ discovery })).toThrow();
  }
  const definitions = Array.from({ length: 22 }, (_, index) => ({ ...definition, name: `metric.query_${index}` }));
  definitions.push({ ...definition, name: 'buffer.write', effects: ['buffer_write'] });
  const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, definitions, lease) };
  const first = await executeGpuOperation({ discovery: { kind: 'list', limit: 20 } }, 'page-1', undefined, bound);
  expect(first.details).toMatchObject({ operation: 'gpu_tool.tools.list' });
  const page = JSON.parse((first.content[0] as { text: string }).text);
  expect(page.data).toMatchObject({
    total: 23,
    offset: 0,
    truncated: true,
    capabilitySummary: {
      checkedOperations: 23,
      admittedOperations: 22,
      deniedOperations: 1,
      admittedEffects: ['replay_position'],
    },
    policy: { argumentChecksStillRequired: true, isAuthorization: false },
  });
  expect(page.data.operations).toHaveLength(20);
  expect(page.data.operations[0]).not.toHaveProperty('risk');
  const last = await executeGpuOperation(
    { discovery: { kind: 'list', cursor: page.data.next, limit: 20 } },
    'page-2',
    undefined,
    bound,
  );
  const tail = JSON.parse((last.content[0] as { text: string }).text);
  expect(tail.data).toMatchObject({ total: 23, offset: 20, truncated: false, next: null });
  expect([...page.data.operations, ...tail.data.operations].map((item: { name: string }) => item.name)).toEqual(
    definitions.map((item) => item.name),
  );
  expect(tail.data.operations.at(-1).capabilityAdmission).toMatchObject({ available: false });
  await expect(
    executeGpuOperation(
      { discovery: { kind: 'list', limit: 20, cursor: { ...page.data.next, fingerprint: '0'.repeat(64) } } },
      'stale',
      undefined,
      bound,
    ),
  ).rejects.toThrow(/fingerprint/);
  await expect(
    executeGpuOperation(
      { discovery: { kind: 'list', limit: 20, cursor: { offset: 24, fingerprint: page.fingerprint } } },
      'out-of-range',
      undefined,
      bound,
    ),
  ).rejects.toThrow(/offset/);
  await expect(
    executeGpuOperation({ operation: 'buffer.write', args: {} }, 'denied', undefined, bound),
  ).rejects.toThrow(/capability/);
  expect(mock.execute).not.toHaveBeenCalled();
  expect(mock.observe).not.toHaveBeenCalled();
  expect(mock.write).not.toHaveBeenCalled();
});

it.each(['replay_fatal_error', 'replay_health_unavailable'])(
  'quarantines native %s without publishing default-zero evidence',
  async (code) => {
    const query: GpuOperationDefinition = {
      ...definition,
      name: 'texture.get_pixel_value',
      namespace: 'texture',
      evidence_kind: null,
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
    mock.execute.mockResolvedValueOnce({
      exitCode: 1,
      stdout: JSON.stringify({
        schema_version: '3.0.0',
        result_kind: query.name,
        ok: false,
        error: {
          code,
          category: 'runtime',
          message: 'Native replay health failed',
          details: { recovery_required: true, session_id: 'native-replay', failure_stage: 'after_operation' },
        },
      }),
    });
    await expect(
      executeGpuOperation({ operation: query.name, args: {} }, 'fatal-read', undefined, bound),
    ).rejects.toThrow(code);
    expect(mock.quarantine).toHaveBeenCalledTimes(1);
    expect(mock.write).not.toHaveBeenCalled();
    expect(mock.observe).not.toHaveBeenCalled();
  },
);
describe('structured GPU operation', () => {
  it('delivers native disassembly target guidance in the model-visible failure', async () => {
    const query: GpuOperationDefinition = {
      ...definition,
      name: 'shader.get_disassembly',
      namespace: 'shader',
      effects: [],
      evidence_kind: null,
      input_schema: {
        type: 'object',
        properties: {
          session_id: { type: 'string' },
          target: { type: 'string' },
        },
        required: ['session_id'],
        additionalProperties: false,
      },
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
    const nativeDetails = {
      session_id: 'native-replay',
      requested_target: 'DXIL',
      available_targets: ['DXBC/DXIL'],
      failure_stage: 'validate_target',
      failure_reason: 'target_unavailable',
      effects_attempted: false,
      context_preserved: true,
    };
    mock.execute.mockResolvedValueOnce({
      exitCode: 1,
      stdout: JSON.stringify({
        schema_version: '3.0.0',
        result_kind: query.name,
        ok: false,
        error: {
          code: 'shader_disassembly_unavailable',
          category: 'validation',
          message: 'Requested disassembly target is unavailable: DXIL',
          details: nativeDetails,
        },
      }),
    });
    const failure = await executeGpuOperation(
      { operation: query.name, args: { target: 'DXIL' } },
      'target-miss',
      undefined,
      bound,
    ).catch((error) => error);
    const delivered = JSON.parse(failure.deliveryResult.content[0].text);
    expect(delivered.nativeFailure.details).toEqual(nativeDetails);
    expect(delivered.mainValidation).toEqual({
      preservationVerified: true,
      leaseState: 'retained',
      basis: 'pure-read',
    });

    const largeDetails = {
      ...nativeDetails,
      available_targets: Array.from({ length: 2400 }, (_, index) => `native-target-${index}`),
    };
    mock.execute.mockResolvedValueOnce({
      exitCode: 1,
      stdout: JSON.stringify({
        schema_version: '3.0.0',
        result_kind: query.name,
        ok: false,
        error: {
          code: 'shader_disassembly_unavailable',
          category: 'validation',
          message: 'Requested disassembly target is unavailable: DXIL',
          details: largeDetails,
        },
      }),
    });
    const largeFailure = await executeGpuOperation(
      { operation: query.name, args: { target: 'DXIL' } },
      'large-target-miss',
      undefined,
      bound,
    ).catch((error) => error);
    const sessionPath = mkdtempSync(path.join(tmpdir(), 'gpu-native-details-'));
    try {
      writeFileSync(path.join(sessionPath, 'session.json'), '{}');
      const resolver = new SessionArtifactResolver({ resolveSessionPath: () => sessionPath });
      const result = artifactizeToolResult({
        sessionId: 'session',
        toolCallId: 'large-target-miss',
        toolName: 'gpu',
        result: largeFailure.deliveryResult,
        resolver,
        pinBelowThreshold: true,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining('artifact_read') });
      const ref = result.details as { ref: string; hash: string };
      const stored = JSON.parse(readArtifactPage(resolver, 'session', ref.ref, { expectedHash: ref.hash }).text!);
      const envelope = JSON.parse(stored.chunks.join(''));
      expect(JSON.parse(envelope.content[0].text).nativeFailure.details).toEqual(largeDetails);
    } finally {
      rmSync(sessionPath, { recursive: true, force: true });
    }
  });
  it('keeps owner startup diagnostics and quarantines the frozen lease without executing or retrying the requested read', async () => {
    const query: GpuOperationDefinition = {
      ...definition,
      name: 'shader.get_source',
      namespace: 'shader',
      evidence_kind: null,
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
    mock.execute.mockResolvedValueOnce({
      exitCode: 1,
      stdout: JSON.stringify({
        schema_version: '3.0.0',
        result_kind: 'gpu_tool.cli',
        ok: false,
        error: {
          code: 'daemon_owner_unavailable',
          category: 'runtime',
          message: 'Daemon ownership is unavailable',
          details: {
            context_id: 'owned-context',
            reason: 'owner_identity_unavailable',
            recovery_hint: 'Inspect the owner before recovering this context.',
            state_path: '/private/state',
            token: 'PRIVATE_TOKEN',
          },
        },
      }),
    });
    const failure = await executeGpuOperation(
      { operation: query.name, args: {} },
      'owner-unavailable',
      undefined,
      bound,
    ).catch((error) => error);
    expect(failure.nativeError).toMatchObject({
      code: 'daemon_owner_unavailable',
      category: 'runtime',
      details: { context_id: 'owned-context', reason: 'owner_identity_unavailable', state_path: '/private/state' },
    });
    expect(failure.deliveryResult.details).toMatchObject({
      nativeFailure: { code: 'daemon_owner_unavailable', category: 'runtime', resultKind: 'gpu_tool.cli', proof: {} },
      mainValidation: { preservationVerified: false, leaseState: 'quarantined' },
      invocation: { operation: 'session.get_context', args: {} },
    });
    expect(failure.deliveryResult.details.nativeFailure.message).toContain(
      'Inspect the owner before recovering this context.',
    );
    expect(JSON.stringify(failure.deliveryResult)).not.toMatch(
      /PRIVATE_TOKEN|private\/state|GPU_PROCESS_IDENTITY_REQUIRED/,
    );
    expect(mock.execute).toHaveBeenCalledOnce();
    expect(mock.execute.mock.calls[0]?.[1]?.[0]).toBe('session.get_context');
    expect(mock.quarantine).toHaveBeenCalledOnce();
    expect(mock.quarantine).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session',
        expectedVersion: 7,
        operation: query.name,
        cause: 'daemon_owner_unavailable',
      }),
    );
    expect(mock.write).not.toHaveBeenCalled();
    expect(mock.observe).not.toHaveBeenCalled();
  });
  it('records the failed native preflight without claiming the shader call ran, keeping the lease it never touched', async () => {
    const query: GpuOperationDefinition = {
      ...definition,
      name: 'shader.get_source',
      namespace: 'shader',
      evidence_kind: null,
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
    mock.execute.mockResolvedValueOnce({
      exitCode: 1,
      stdout: JSON.stringify({
        schema_version: '3.0.0',
        result_kind: 'session.get_context',
        ok: false,
        error: { code: 'context_query_failed', category: 'runtime', message: 'No current native state' },
      }),
    });
    const failure = await executeGpuOperation(
      { operation: query.name, args: {} },
      'preflight-failure',
      undefined,
      bound,
    ).catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.deliveryResult.details).toMatchObject({
      operation: query.name,
      nativeFailure: { resultKind: 'session.get_context', proof: {} },
      invocation: { operation: 'session.get_context', args: {} },
      mainValidation: { preservationVerified: true, leaseState: 'retained', basis: 'operation-not-run' },
    });
    expect(mock.quarantine).not.toHaveBeenCalled();
    expect(mock.execute).toHaveBeenCalledOnce();
    expect(mock.execute.mock.calls[0]?.[1]?.[0]).toBe('session.get_context');
    expect(mock.write).not.toHaveBeenCalled();
  });
  it('keeps the original failure invocation when its restoration verification also fails', async () => {
    const query: GpuOperationDefinition = {
      ...definition,
      name: 'shader.get_source',
      namespace: 'shader',
      evidence_kind: null,
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
    mock.execute.mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        result_kind: 'session.get_context',
        meta: { process_identity: processIdentity },
        data: {
          context_id: 'owned-context',
          current_session_id: 'native-replay',
          runtime: { active_event_id: 11 },
          sessions: [{ session_id: 'native-replay', capture_file_id: 'native-capture', shader_replacements: [] }],
        },
      }),
    });
    mock.execute.mockResolvedValueOnce({
      exitCode: 1,
      stdout: JSON.stringify({
        schema_version: '3.0.0',
        result_kind: query.name,
        ok: false,
        error: {
          code: 'shader_binding_lookup_failed',
          category: 'runtime',
          message: 'Stage unbound',
          details: {
            failure_stage: 'resolve_binding',
            failure_reason: 'stage_unbound',
            replay_state_restored: true,
            context_id: 'owned-context',
            session_id: 'native-replay',
            restored_event_id: 11,
          },
        },
      }),
    });
    mock.execute.mockResolvedValueOnce({
      exitCode: 1,
      stdout: JSON.stringify({
        schema_version: '3.0.0',
        result_kind: 'session.get_context',
        ok: false,
        error: { code: 'context_query_failed', category: 'runtime', message: 'Cannot verify current state' },
      }),
    });
    const failure = await executeGpuOperation(
      { operation: query.name, args: {} },
      'restore-check-failure',
      undefined,
      bound,
    ).catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.deliveryResult.details).toMatchObject({
      nativeFailure: { code: 'shader_binding_lookup_failed', resultKind: query.name, proof: {} },
      invocation: { operation: query.name, args: { session_id: 'native-replay' } },
      mainValidation: { preservationVerified: false, leaseState: 'quarantined' },
    });
    expect(mock.execute).toHaveBeenCalledTimes(3);
    expect(mock.quarantine).toHaveBeenCalledOnce();
    expect(mock.write).not.toHaveBeenCalled();
  });
  it('does not sign experimental evidence without live process-birth provenance, and keeps the measured replay', async () => {
    mock.execute.mockResolvedValueOnce(editEntrySnapshot);
    mock.execute.mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        result_kind: input.operation,
        meta: { process_identity: { status: 'unavailable', reason: 'process_birth_unavailable' } },
        data: eventMetricResult({ durations: [[11, 2e-6]] }),
      }),
    });
    await expect(executeGpuOperation(input, 'missing-process', undefined, context)).rejects.toThrow(
      /GPU_PROCESS_IDENTITY_REQUIRED/,
    );
    expect(mock.write).not.toHaveBeenCalled();
    expect(mock.quarantine).not.toHaveBeenCalled();
  });
  it('denies a fresh turn on a quarantined lease with explicit lifecycle recovery', async () => {
    mock.lease.mockReturnValue(null);
    mock.retainedLease.mockReturnValue({ ...lease, quarantineReason: 'native outcome uncertain' });
    const fresh = {
      ...context,
      turnId: 'next-turn',
      gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [definition], null),
    };
    await expect(executeGpuOperation(input, 'call', undefined, fresh)).rejects.toThrow(
      /GPU_CONTEXT_QUARANTINED:.*capture_recover/,
    );
    expect(mock.execute).not.toHaveBeenCalled();
    expect(mock.write).not.toHaveBeenCalled();
  });
  it('injects only native replay identity and frozen binding, then issues a main receipt', async () => {
    const tool = createGpuTool('session', 'project', {
      access: 'execute',
      operations: 'execute',
      discovery: 'full',
      actions: [],
    });
    const result = await tool.execute('call', input, undefined, undefined, context);
    expect(result.isError).not.toBe(true);
    expect(mock.execute).toHaveBeenCalledWith(
      'call',
      [
        input.operation,
        '--args-json',
        JSON.stringify({ session_id: 'native-replay' }),
        '--daemon-context',
        'owned-context',
      ],
      expect.objectContaining({ settings: expect.objectContaining({ command: 'native-gpu', env: { FROZEN: 'yes' } }) }),
    );
    expect(mock.write).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session',
        projectId: 'project',
        turnId: 'turn',
        toolCallId: 'call',
        experimentId: 'experiment',
        contextId: 'owned-context',
        replaySessionId: 'native-replay',
        exitCode: 0,
      }),
      undefined,
    );
    const text = JSON.parse((result.content[0] as { text: string }).text) as {
      gpuExecutionIdentity: Record<string, string>;
    };
    expect(text.gpuExecutionIdentity).toEqual({
      productSessionId: 'session',
      contextId: 'owned-context',
      replaySessionId: 'native-replay',
      captureFileId: 'native-capture',
    });
    expect(result.details).toMatchObject({ gpuExecutionIdentity: text.gpuExecutionIdentity });
    // What the result was produced from and under is recorded beside it, not in the text the model reads.
    expect(result.details).toMatchObject({
      gpuProvenance: { definitionsFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u) },
    });
    expect((result.content[0] as { text: string }).text).not.toContain('gpuProvenance');
    const { startedAt, completedAt } = mock.write.mock.calls[0]![0];
    expect(startedAt).toBeGreaterThan(0);
    expect(completedAt).toBeGreaterThanOrEqual(startedAt);
    expect(JSON.parse((result.content[0] as { text: string }).text).invocation).toMatchObject({
      kind: 'main-validated-cli-arguments',
      operation: input.operation,
      args: { session_id: 'native-replay' },
      startedAt,
      completedAt,
    });
    expect(result.details).toMatchObject({
      invocation: { args: { session_id: 'native-replay' }, argsFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) },
    });
  });
  it.each(['read-only', 'workspace-write'] as const)(
    'denies the %s ceiling even with a valid lease',
    async (accessCeiling) => {
      await expect(executeGpuOperation(input, 'call', undefined, { ...context, accessCeiling })).rejects.toThrow(
        /DENIED/,
      );
      expect(mock.execute).not.toHaveBeenCalled();
    },
  );
  it('allows a custom identity with a full ceiling and the owning lease', async () => {
    await expect(
      executeGpuOperation(input, 'call', undefined, { ...context, agentId: 'custom', accessCeiling: 'full' }),
    ).resolves.toMatchObject({ details: { exitCode: 0 } });
    // The entry read, then the operation.
    expect(mock.execute).toHaveBeenCalledTimes(2);
  });
  it('denies offline children and foreign/default contexts', async () => {
    await expect(
      executeGpuOperation(input, 'call', undefined, { ...context, excludeGpuLeaseTools: true }),
    ).rejects.toThrow();
    for (const invalid of [null, { ...lease, ownerProjectId: 'foreign' }, { ...lease, contextId: 'default' }]) {
      mock.lease.mockReturnValue(invalid);
      await expect(executeGpuOperation(input, 'call', undefined, context)).rejects.toThrow();
    }
    expect(mock.execute).not.toHaveBeenCalled();
  });
  it.each(['session_id', 'context_id', 'daemon_context'])('rejects model supplied %s', async (key) => {
    await expect(
      executeGpuOperation({ ...input, args: { [key]: 'foreign' } }, 'call', undefined, context),
    ).rejects.toThrow(/main-owned/);
    expect(mock.execute).not.toHaveBeenCalled();
  });
  it.each([
    { exitCode: 124, stdout: '{}' },
    { exitCode: 1, stdout: '{"ok":true}' },
    { exitCode: 0, stdout: '' },
    { exitCode: 0, stdout: '{"ok":false}' },
  ])('does not issue a receipt after failure %j', async (result) => {
    mock.execute.mockResolvedValue(result);
    await expect(executeGpuOperation(input, 'call', undefined, context)).rejects.toThrow();
    expect(mock.write).not.toHaveBeenCalled();
    expect(mock.quarantine).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session',
        expectedVersion: 7,
        operation: input.operation,
        reason: expect.stringContaining('uncertain'),
      }),
    );
  });
  it.each(['shader_source_target_read_only', 'shader_patch_diff_failed'])(
    'quarantines %s when only replacement was ruled out',
    async (code) => {
      const replacement: GpuOperationDefinition = {
        ...definition,
        name: 'shader.edit_and_replace',
        namespace: 'shader',
        effects: ['shader_replacement', 'replay_position', 'artifact_write'],
        evidence_kind: 'intervention',
      };
      const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [replacement], lease) };
      mock.execute.mockResolvedValueOnce(editEntrySnapshot).mockResolvedValueOnce({
        exitCode: 1,
        stdout: JSON.stringify({
          schema_version: '3.0.0',
          result_kind: replacement.name,
          ok: false,
          error: {
            code,
            category: 'validation',
            message: 'Source encoding is not safely editable',
            details: { replacement_attempted: false, context_preserved: true },
          },
        }),
      });
      await expect(
        executeGpuOperation({ operation: replacement.name, args: {}, experimentId: 'exp' }, 'edit', undefined, bound),
      ).rejects.toThrow(code);
      expect(mock.quarantine).toHaveBeenCalledOnce();
      expect(mock.write).not.toHaveBeenCalled();
      mock.lease.mockReturnValue(null);
      await expect(
        executeGpuOperation({ discovery: { kind: 'describe', operation: replacement.name } }, 'next', undefined, bound),
      ).rejects.toThrow();
      expect(mock.execute).toHaveBeenCalledTimes(2);
    },
  );
  it('permits a native query after a proven pre-effect rejection without signing an intervention', async () => {
    const replacement: GpuOperationDefinition = {
      ...definition,
      name: 'shader.edit_and_replace',
      namespace: 'shader',
      effects: ['shader_replacement', 'replay_position'],
      evidence_kind: 'intervention',
    };
    const query: GpuOperationDefinition = {
      ...definition,
      name: 'event.get_active',
      namespace: 'event',
      effects: [],
      evidence_kind: null,
    };
    const bound = {
      ...context,
      gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [replacement, query], lease),
    };
    mock.execute.mockResolvedValueOnce(editEntrySnapshot).mockResolvedValueOnce({
      exitCode: 1,
      stdout: JSON.stringify({
        schema_version: '3.0.0',
        result_kind: replacement.name,
        ok: false,
        error: {
          code: 'shader_patch_diff_failed',
          category: 'validation',
          message: 'Diff removal does not match',
          details: { failure_stage: 'validate_request', effects_attempted: false, context_preserved: true },
        },
      }),
    });
    await expect(
      executeGpuOperation({ operation: replacement.name, args: {}, experimentId: 'exp' }, 'bad-diff', undefined, bound),
    ).rejects.toThrow('shader_patch_diff_failed');
    mock.execute.mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        result_kind: query.name,
        data: { session_id: 'native-replay', active_event_id: 1248 },
      }),
    });
    await expect(
      executeGpuOperation({ operation: query.name, args: {} }, 'read', undefined, bound),
    ).resolves.toBeDefined();
    expect(mock.execute).toHaveBeenCalledTimes(3);
    expect(mock.quarantine).not.toHaveBeenCalled();
    expect(mock.write).not.toHaveBeenCalled();
    expect(mock.observe).not.toHaveBeenCalled();
  });
  it('delivers an unchanged shader result without an intervention receipt and keeps the owning replay usable', async () => {
    const replacement: GpuOperationDefinition = {
      ...definition,
      name: 'shader.edit_and_replace',
      namespace: 'shader',
      effects: ['shader_replacement', 'replay_position'],
      evidence_kind: 'intervention',
    };
    const query: GpuOperationDefinition = {
      ...definition,
      name: 'event.get_active',
      namespace: 'event',
      effects: [],
      evidence_kind: null,
    };
    const bound = {
      ...context,
      gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [replacement, query], lease),
    };
    const hash = 'a'.repeat(64);
    const data = {
      replacement_id: 'not-applied',
      status: 'noop',
      resolved_event_id: 7,
      replacement: {
        replacement_id: 'not-applied',
        status: 'noop',
        resolved_event_id: 7,
        original_shader_id: 'ResourceId::9',
        original_shader_hash: hash,
        applied_to_shader_hash: hash,
        compile: {
          build_input: { status: 'unavailable', reason: 'No successful shader build and replacement observed.' },
        },
      },
    };
    mock.execute.mockResolvedValueOnce(editEntrySnapshot).mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        schema_version: '3.0.0',
        ok: true,
        result_kind: replacement.name,
        meta: { process_identity: processIdentity },
        data,
      }),
    });
    const result = await executeGpuOperation(
      { operation: replacement.name, args: {}, experimentId: 'noop-exp' },
      'noop',
      undefined,
      bound,
    );
    expect(JSON.parse(result.content[0].type === 'text' ? result.content[0].text : '')).toMatchObject({
      result: { data },
      executionEvidence: { status: 'not-executed', reason: 'native-shader-noop', receiptIssued: false },
    });
    expect(result.details?.receipt).toBeUndefined();
    expect(mock.write).not.toHaveBeenCalled();
    expect(mock.quarantine).not.toHaveBeenCalled();
    expect(mock.observe).toHaveBeenCalledOnce();
    expect(() =>
      verifyRollbackIdentity(
        { ...replacement, evidence_kind: 'rollback' },
        { replacement_id: 'not-applied' },
        'owned-context',
        'noop-exp',
      ),
    ).toThrow(/host-verified intervention/);
    mock.execute.mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        result_kind: query.name,
        data: { session_id: 'native-replay', active_event_id: 7 },
      }),
    });
    await expect(
      executeGpuOperation({ operation: query.name, args: {} }, 'follow-up', undefined, bound),
    ).resolves.toBeDefined();
  });

  it('reuses synchronous gpuAuthorized admission without re-running authorizeGpuOperation', async () => {
    const query: GpuOperationDefinition = { ...definition, name: 'resource.list', effects: [], evidence_kind: null };
    const bound = {
      ...context,
      gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease),
    };
    const admitted = GpuOperationPolicy.authorizeGpuOperation(query.name, {}, bound, 'native-replay', 'native-capture');
    const spy = vi.spyOn(GpuOperationPolicy, 'authorizeGpuOperation');
    mock.lease.mockReturnValue(lease);
    mock.execute.mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, result_kind: query.name, data: { resources: [] } }),
    });
    try {
      const result = await executeGpuOperation({ operation: query.name, args: {} }, 'sync-fast', undefined, {
        ...bound,
        gpuAuthorized: {
          operation: query.name,
          contextId: lease.contextId,
          leaseVersion: lease.version,
          replaySessionId: 'native-replay',
          captureFileId: 'native-capture',
          argsFingerprint: gpuDigest({}),
          definition: admitted.definition,
          args: admitted.args,
          protectedPaths: admitted.protectedPaths,
          syncFastPath: true,
        },
      });
      expect(result.isError).not.toBe(true);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
  it.each(['status', 'id', 'event', 'hash', 'build', 'lease', 'observe', 'cancel'])(
    'does not trust an unchanged shader result with invalid %s',
    async (failure) => {
      const replacement: GpuOperationDefinition = {
        ...definition,
        name: 'shader.edit_and_replace',
        namespace: 'shader',
        effects: ['shader_replacement', 'replay_position'],
        evidence_kind: 'intervention',
      };
      const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [replacement], lease) };
      const data = {
        replacement_id: 'untrusted-noop',
        status: 'noop',
        resolved_event_id: 7,
        replacement: {
          replacement_id: 'untrusted-noop',
          status: 'noop',
          resolved_event_id: 7,
          original_shader_id: 'ResourceId::9',
          original_shader_hash: 'a'.repeat(64),
          applied_to_shader_hash: 'a'.repeat(64),
          compile: { build_input: { status: 'unavailable' } },
        },
      };
      if (failure === 'status') data.replacement.status = 'applied';
      if (failure === 'id') data.replacement.replacement_id = 'different';
      if (failure === 'event') data.replacement.resolved_event_id = 8;
      if (failure === 'hash') data.replacement.applied_to_shader_hash = 'b'.repeat(64);
      if (failure === 'build') data.replacement.compile.build_input.status = 'available';
      if (failure === 'lease')
        mock.lease
          .mockReturnValueOnce(lease)
          .mockReturnValueOnce(lease)
          .mockReturnValueOnce({ ...lease, version: 8 });
      if (failure === 'observe') mock.observe.mockRejectedValueOnce(new Error('observation failed'));
      const controller = new AbortController();
      mock.execute.mockResolvedValueOnce(editEntrySnapshot);
      mock.execute.mockImplementationOnce(async () => {
        if (failure === 'cancel') controller.abort();
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, result_kind: replacement.name, data }) };
      });
      await expect(
        executeGpuOperation(
          { operation: replacement.name, args: {}, experimentId: 'untrusted-noop-exp' },
          'noop',
          controller.signal,
          bound,
        ),
      ).rejects.toThrow();
      expect(mock.quarantine).toHaveBeenCalledOnce();
      expect(mock.write).not.toHaveBeenCalled();
    },
  );
  it('keeps the owning replay usable after a proven pre-effect validation rejection', async () => {
    const query: GpuOperationDefinition = {
      ...definition,
      name: 'pipeline.get_state',
      namespace: 'pipeline',
      effects: ['replay_position'],
      evidence_kind: null,
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
    mock.execute.mockResolvedValueOnce(editEntrySnapshot);
    mock.execute.mockResolvedValueOnce({
      exitCode: 1,
      stdout: JSON.stringify({
        schema_version: '3.0.0',
        result_kind: query.name,
        ok: false,
        error: {
          code: 'unsupported_target',
          category: 'validation',
          message: 'Target unavailable',
          details: { effects_attempted: false, context_preserved: true },
        },
      }),
    });
    await expect(executeGpuOperation({ operation: query.name, args: {} }, 'invalid', undefined, bound)).rejects.toThrow(
      /unsupported_target/,
    );
    expect(mock.quarantine).not.toHaveBeenCalled();
    await expect(
      executeGpuOperation({ discovery: { kind: 'describe', operation: query.name } }, 'next', undefined, bound),
    ).resolves.toBeDefined();
    expect(mock.write).not.toHaveBeenCalled();
  });
  it.each(['get_shader', 'get_stage_state', 'get_constant_buffers', 'get_resource_bindings'])(
    'rechecks the frozen owning lease after pipeline %s stage rejection without retrying',
    async (action) => {
      const query: GpuOperationDefinition = {
        ...definition,
        name: `pipeline.${action}`,
        namespace: 'pipeline',
        effects: ['replay_position'],
        evidence_kind: null,
        input_schema: {
          type: 'object',
          properties: { session_id: { type: 'string' }, stage: { type: 'string' } },
          required: ['session_id', 'stage'],
          additionalProperties: false,
        },
      };
      const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
      const order: string[] = [];
      mock.lease.mockImplementation(() => {
        order.push('lease');
        return lease;
      });
      mock.execute.mockResolvedValueOnce(editEntrySnapshot);
      mock.execute.mockImplementationOnce(async () => {
        order.push('native-rejection');
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            schema_version: '3.0.0',
            result_kind: query.name,
            ok: false,
            error: {
              code: 'shader_stage_unsupported',
              category: 'capability',
              message: 'RT stage is unsupported',
              details: { failure_stage: 'validate_stage', effects_attempted: false, context_preserved: true },
            },
          }),
        };
      });
      const failure = await executeGpuOperation(
        { operation: query.name, args: { stage: 'RT' } },
        'unsupported-stage',
        undefined,
        bound,
      ).catch((error) => error);
      expect(order).toEqual(['lease', 'lease', 'native-rejection', 'lease']);
      expect(failure.deliveryResult).toMatchObject({
        isError: true,
        details: {
          mainValidation: { preservationVerified: true, leaseState: 'retained' },
          nativeFailure: {
            code: 'shader_stage_unsupported',
            category: 'capability',
            proof: { effects_attempted: false, context_preserved: true },
          },
        },
      });
      expect(mock.execute).toHaveBeenCalledTimes(2);
      expect(mock.quarantine).not.toHaveBeenCalled();
      expect(mock.write).not.toHaveBeenCalled();
      expect(mock.observe).not.toHaveBeenCalled();
      mock.execute.mockResolvedValueOnce(editEntrySnapshot);
      mock.execute.mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, result_kind: query.name, data: { stage_state: { stage: 'PS' } } }),
      });
      await expect(
        executeGpuOperation({ operation: query.name, args: { stage: 'PS' } }, 'explicit-next-query', undefined, bound),
      ).resolves.toBeDefined();
      expect(mock.execute).toHaveBeenCalledTimes(4);
      expect(mock.quarantine).not.toHaveBeenCalled();
    },
  );
  it.each([
    { variant: 'missing-proof', retained: true },
    { variant: 'capture-drift', retained: false },
  ])(
    'retains a stage capability rejection without a no-effect proof only at its verified entry: $variant',
    async ({ variant, retained }) => {
      const query: GpuOperationDefinition = {
        ...definition,
        name: 'pipeline.get_stage_state',
        namespace: 'pipeline',
        effects: ['replay_position'],
        evidence_kind: null,
      };
      const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
      if (variant === 'capture-drift')
        mock.lease
          .mockReturnValueOnce(lease)
          .mockReturnValueOnce(lease)
          .mockReturnValue({
            ...lease,
            runtimeContext: { ...lease.runtimeContext, captureFileId: 'foreign-capture' },
          });
      mock.execute.mockResolvedValueOnce(editEntrySnapshot);
      mock.execute.mockResolvedValueOnce({
        exitCode: 1,
        stdout: JSON.stringify({
          schema_version: '3.0.0',
          result_kind: query.name,
          ok: false,
          error: {
            code: variant === 'unknown-code' ? 'other_capability_error' : 'shader_stage_unsupported',
            category: 'capability',
            message: 'Stage unavailable',
            details: {
              failure_stage: variant === 'post-effect' ? 'after_operation' : 'validate_stage',
              context_preserved: true,
              ...(variant === 'missing-proof' ? {} : { effects_attempted: false }),
            },
          },
        }),
      });
      const failure = await executeGpuOperation(
        { operation: query.name, args: {} },
        'stage-failure',
        undefined,
        bound,
      ).catch((error) => error);
      expect(failure.deliveryResult).toMatchObject({
        isError: true,
        details: {
          mainValidation: retained
            ? { preservationVerified: true, leaseState: 'retained', basis: 'position-verified' }
            : { preservationVerified: false, leaseState: 'quarantined' },
          nativeFailure: { proof: {} },
        },
      });
      expect(mock.quarantine).toHaveBeenCalledTimes(retained ? 0 : 1);
      // The entry read and the operation; a verified entry is read once more.
      expect(mock.execute).toHaveBeenCalledTimes(retained ? 3 : 2);
      expect(mock.write).not.toHaveBeenCalled();
      expect(mock.observe).not.toHaveBeenCalled();
    },
  );
  it.each([true, false])(
    'retains a mesh resource miss on a no-effect proof or a verified entry: %s',
    async (proven) => {
      const query: GpuOperationDefinition = {
        ...definition,
        name: 'mesh.decode_index_data',
        namespace: 'mesh',
        evidence_kind: null,
      };
      const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
      mock.execute.mockResolvedValueOnce(editEntrySnapshot);
      mock.execute.mockResolvedValueOnce({
        exitCode: 1,
        stdout: JSON.stringify({
          schema_version: '3.0.0',
          result_kind: query.name,
          ok: false,
          error: {
            code: 'resource_not_found',
            category: 'validation',
            message: 'Resource not found',
            details: {
              session_id: 'native-replay',
              failure_stage: 'resolve_buffer',
              private_path: 'private native diagnostic',
              ...(proven ? { effects_attempted: false, context_preserved: true } : {}),
            },
          },
        }),
      });
      const failure = await executeGpuOperation(
        { operation: query.name, args: {} },
        'missing-resource',
        undefined,
        bound,
      ).catch((error) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toMatch(/resource_not_found/);
      expect(failure.deliveryResult).toMatchObject({
        isError: true,
        details: {
          operation: query.name,
          exitCode: 1,
          mainValidation: proven
            ? { preservationVerified: true, leaseState: 'retained' }
            : { preservationVerified: true, leaseState: 'retained', basis: 'position-verified' },
          nativeFailure: {
            code: 'resource_not_found',
            category: 'validation',
            proof: proven ? { effects_attempted: false, context_preserved: true } : {},
          },
          gpuExecutionIdentity: {
            productSessionId: 'session',
            contextId: 'owned-context',
            replaySessionId: 'native-replay',
            captureFileId: 'native-capture',
          },
        },
      });
      const delivered = JSON.parse(failure.deliveryResult.content[0].text);
      expect(delivered).toMatchObject({ ok: false, source: 'main-qualified-native-failure' });
      expect(delivered.nativeFailure).toEqual(failure.deliveryResult.details.nativeFailure);
      expect(delivered.mainValidation).toEqual(failure.deliveryResult.details.mainValidation);
      expect(failure.deliveryResult.details).not.toHaveProperty('receipt');
      expect(JSON.stringify(failure.deliveryResult)).not.toMatch(/private_path|private native diagnostic/);
      expect(mock.quarantine).not.toHaveBeenCalled();
      expect(mock.write).not.toHaveBeenCalled();
      expect(mock.observe).not.toHaveBeenCalled();
      const calls = mock.execute.mock.calls.length;
      mock.execute.mockResolvedValueOnce(editEntrySnapshot);
      mock.execute.mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, result_kind: query.name, data: { indices: [2, 3, 5] } }),
      });
      await expect(
        executeGpuOperation({ operation: query.name, args: {} }, 'next-read', undefined, bound),
      ).resolves.toBeDefined();
      expect(mock.execute).toHaveBeenCalledTimes(calls + 2);
      expect(mock.quarantine).not.toHaveBeenCalled();
    },
  );
  it.each([
    { category: 'validation', proof: true },
    { category: 'validation', proof: false },
    { category: 'runtime', proof: true },
    { category: 'runtime', proof: false },
  ])(
    'keeps the lease after a pure read misses a resource: category=$category proof=$proof',
    async ({ category, proof }) => {
      const query: GpuOperationDefinition = {
        ...definition,
        name: 'resource.get_details',
        namespace: 'resource',
        effects: [],
        evidence_kind: null,
        input_schema: {
          type: 'object',
          properties: { session_id: { type: 'string' }, resource_id: { type: 'string' } },
          required: ['session_id', 'resource_id'],
          additionalProperties: false,
        },
      };
      const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
      mock.execute.mockResolvedValueOnce({
        exitCode: 1,
        stdout: JSON.stringify({
          schema_version: '3.0.0',
          result_kind: query.name,
          ok: false,
          error: {
            code: 'resource_not_found',
            category,
            message: 'Resource not found',
            details: {
              session_id: 'native-replay',
              failure_stage: 'resolve_resource',
              ...(proof ? { effects_attempted: false, context_preserved: true } : {}),
            },
          },
        }),
      });
      const args = { resource_id: '9007199254741021' };
      const failure = await executeGpuOperation(
        { operation: query.name, args },
        'details-miss',
        undefined,
        bound,
      ).catch((error) => error);
      expect(failure.deliveryResult).toMatchObject({
        isError: true,
        details: {
          operation: query.name,
          mainValidation: { preservationVerified: true, leaseState: 'retained', basis: 'pure-read' },
          nativeFailure: {
            code: 'resource_not_found',
            category,
            proof: proof ? { effects_attempted: false, context_preserved: true } : {},
          },
          invocation: { args: { resource_id: args.resource_id, session_id: 'native-replay' } },
        },
      });
      expect(mock.quarantine).not.toHaveBeenCalled();
      expect(mock.write).not.toHaveBeenCalled();
      expect(mock.observe).not.toHaveBeenCalled();
      mock.execute.mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          result_kind: query.name,
          data: { details: { resource_id: 'ResourceId::9007199254741021', width: 8 } },
        }),
      });
      await expect(
        executeGpuOperation({ operation: query.name, args }, 'next-details', undefined, bound),
      ).resolves.toBeDefined();
      expect(mock.execute).toHaveBeenCalledTimes(2);
    },
  );
  it('quarantines the replay when a pure read reports that the replay itself failed', async () => {
    const query: GpuOperationDefinition = {
      ...definition,
      name: 'resource.get_details',
      namespace: 'resource',
      effects: [],
      evidence_kind: null,
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
    mock.execute.mockResolvedValueOnce({
      exitCode: 1,
      stdout: JSON.stringify({
        schema_version: '3.0.0',
        result_kind: query.name,
        ok: false,
        error: {
          code: 'replay_fatal_error',
          category: 'runtime',
          message: 'The replay device was lost',
          details: { session_id: 'native-replay' },
        },
      }),
    });
    const failure = await executeGpuOperation(
      { operation: query.name, args: {} },
      'fatal-read',
      undefined,
      bound,
    ).catch((error) => error);
    expect(failure.deliveryResult.details).toMatchObject({
      nativeFailure: { code: 'replay_fatal_error' },
      mainValidation: { preservationVerified: false, leaseState: 'quarantined' },
    });
    expect(mock.quarantine).toHaveBeenCalledWith(
      expect.objectContaining({ operation: query.name, cause: 'replay_fatal_error' }),
    );
  });
  it('quarantines a pre-effect claim when the owning lease changed', async () => {
    const query: GpuOperationDefinition = {
      ...definition,
      name: 'pipeline.get_state',
      namespace: 'pipeline',
      effects: ['replay_position'],
      evidence_kind: null,
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
    mock.lease
      .mockReturnValueOnce(lease)
      .mockReturnValueOnce(lease)
      .mockReturnValueOnce({ ...lease, version: 8 });
    mock.execute.mockResolvedValueOnce({
      exitCode: 1,
      stdout: JSON.stringify({
        schema_version: '3.0.0',
        result_kind: query.name,
        ok: false,
        error: {
          code: 'unsupported_target',
          category: 'validation',
          message: 'Target unavailable',
          details: { effects_attempted: false, context_preserved: true },
        },
      }),
    });
    const failure = await executeGpuOperation({ operation: query.name, args: {} }, 'invalid', undefined, bound).catch(
      (error) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure.deliveryResult).toMatchObject({
      isError: true,
      details: {
        mainValidation: { preservationVerified: false, leaseState: 'quarantined' },
        nativeFailure: { proof: {} },
      },
    });
    expect(failure.deliveryResult.details.nativeFailure.proof).not.toHaveProperty('context_preserved');
    expect(mock.quarantine).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session',
        expectedVersion: 7,
        reason: expect.stringContaining('uncertain'),
      }),
    );
  });
  it('quarantines when a no-effect proof cannot be tied to the unchanged owning lease', async () => {
    const replacement: GpuOperationDefinition = {
      ...definition,
      name: 'shader.edit_and_replace',
      namespace: 'shader',
      effects: ['shader_replacement', 'replay_position'],
      evidence_kind: 'intervention',
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [replacement], lease) };
    mock.lease
      .mockReturnValueOnce(lease)
      .mockReturnValueOnce(lease)
      .mockReturnValueOnce({ ...lease, version: 8 });
    mock.execute.mockResolvedValueOnce(editEntrySnapshot);
    mock.execute.mockResolvedValueOnce({
      exitCode: 1,
      stdout: JSON.stringify({
        schema_version: '3.0.0',
        result_kind: replacement.name,
        ok: false,
        error: {
          code: 'shader_source_target_read_only',
          category: 'validation',
          message: 'Source encoding is not safely editable',
          details: { effects_attempted: false, context_preserved: true },
        },
      }),
    });
    await expect(
      executeGpuOperation({ operation: replacement.name, args: {} }, 'edit', undefined, bound),
    ).rejects.toThrow();
    expect(mock.quarantine).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session',
        expectedVersion: 7,
        reason: expect.stringContaining('uncertain'),
      }),
    );
  });
  it('does not issue a receipt if cancelled or ownership changes while running', async () => {
    const controller = new AbortController();
    mock.execute.mockImplementationOnce(async () => {
      controller.abort();
      return { exitCode: 0, stdout: '{}' };
    });
    await expect(executeGpuOperation(input, 'call', controller.signal, context)).rejects.toThrow();
    mock.lease.mockReturnValueOnce(lease).mockReturnValueOnce({ ...lease, version: 8 });
    await expect(executeGpuOperation(input, 'call', undefined, context)).rejects.toThrow(/changed/);
    expect(mock.write).not.toHaveBeenCalled();
  });
  it('fails before native mutation when trusted storage is unavailable', async () => {
    mock.prepare.mockImplementationOnce(() => {
      throw new Error('safeStorage unavailable');
    });
    await expect(executeGpuOperation(input, 'call', undefined, context)).rejects.toThrow(/safeStorage/);
    expect(mock.execute).not.toHaveBeenCalled();
  });
  it('does not persist ordinary native queries without an experiment binding', async () => {
    const result = await executeGpuOperation({ operation: input.operation, args: {} }, 'call', undefined, context);
    expect(result.details).toMatchObject({
      invocation: { startedAt: expect.any(Number), completedAt: expect.any(Number) },
    });
    expect(mock.prepare).not.toHaveBeenCalled();
    expect(mock.write).not.toHaveBeenCalled();
  });
  it('accepts only exact session-scoped native operation syntax', () => {
    for (const operation of ['rdXshaderXedit_and_replace', 'shader.edit_and_replace;exit']) {
      expect(GpuOperationInputSchema.safeParse({ operation, args: {} }).success).toBe(false);
    }
  });
});

it.each([
  { result_kind: 'shader.edit_and_replace', data: {} },
  { result_kind: 'metric.get_event_durations', data: { session_id: 'foreign' } },
])('refuses operation/replay mismatch before signing', async (payload) => {
  mock.execute.mockResolvedValueOnce(editEntrySnapshot);
  mock.execute.mockResolvedValue({ exitCode: 0, stdout: JSON.stringify({ ok: true, ...payload }) });
  await expect(executeGpuOperation(input, 'call', undefined, context)).rejects.toThrow(/mismatch|result_kind/);
  expect(mock.write).not.toHaveBeenCalled();
});

it('rejects using a newly rebound identity in an old prepared turn before invoking native code', async () => {
  mock.lease.mockReturnValue({ ...lease, version: 8 });
  await expect(executeGpuOperation(input, 'call', undefined, context)).rejects.toThrow(/prepare/);
  expect(mock.execute).not.toHaveBeenCalled();
  expect(mock.quarantine).not.toHaveBeenCalled();
});

it('observes performance output only after native measurement and durable receipt complete with frozen CLI', async () => {
  const order: string[] = [];
  mock.execute.mockResolvedValueOnce(editEntrySnapshot);
  mock.execute.mockImplementationOnce(async () => {
    order.push('measure');
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        result_kind: input.operation,
        meta: { process_identity: processIdentity },
        data: eventMetricResult({ durations: [[11, 2e-6]] }),
      }),
    };
  });
  mock.write.mockImplementationOnce(() => {
    order.push('receipt');
    return undefined;
  });
  mock.observe.mockImplementationOnce(async () => {
    order.push('observe');
  });
  await executeGpuOperation(input, 'call', undefined, context);
  expect(order).toEqual(['measure', 'receipt', 'observe']);
  expect(mock.observe).toHaveBeenCalledWith(
    { projectId: 'project', sessionId: 'session' },
    input.operation,
    'call',
    context.gpuBinding?.cli,
    true,
  );
});

it('returns a read-only native query without a second replay observation', async () => {
  const query: GpuOperationDefinition = {
    ...definition,
    name: 'event.get_active',
    namespace: 'event',
    effects: [],
    evidence_kind: null,
  };
  const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
  mock.execute.mockResolvedValueOnce({
    exitCode: 0,
    stdout: JSON.stringify({
      ok: true,
      result_kind: query.name,
      data: { active_event_id: 1248 },
    }),
  });
  await executeGpuOperation({ operation: query.name, args: {} }, 'read', undefined, bound);
  expect(mock.execute).toHaveBeenCalledTimes(1);
  expect(mock.observe).not.toHaveBeenCalled();
  expect(mock.write).not.toHaveBeenCalled();
});

it('holds one native transaction through observation so concurrent commands cannot change the recorded event', async () => {
  const order: string[] = [];
  let release!: () => void;
  mock.execute.mockImplementation(async (command: string, args: string[]) => {
    order.push(args[0] === 'session.get_context' ? 'entry' : 'native');
    return defaultNativeAnswer(command, args);
  });
  mock.observe.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        order.push('observe-start');
        release = resolve;
      }),
  );
  const first = executeGpuOperation(input, 'first', undefined, context);
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  const second = executeGpuOperation(input, 'second', undefined, context);
  await Promise.resolve();
  expect(order).toEqual(['entry', 'native', 'observe-start']);
  release();
  await Promise.all([first, second]);
  expect(order).toEqual(['entry', 'native', 'observe-start', 'entry', 'native']);
});

it('discovers from frozen definitions without CLI execution or receipts', async () => {
  const result = await executeGpuOperation(
    { discovery: { kind: 'search', query: 'durations', limit: 8 } },
    'find',
    undefined,
    context,
  );
  expect(result.details).toMatchObject({ operation: 'gpu_tool.tools.search' });
  expect(JSON.parse((result.content[0] as { text: string }).text).data.matches[0]).toMatchObject({
    name: definition.name,
    effects: definition.effects,
  });
  expect(mock.execute).not.toHaveBeenCalled();
  expect(mock.write).not.toHaveBeenCalled();
  const described = await executeGpuOperation(
    { discovery: { kind: 'describe', operation: definition.name } },
    'describe',
    undefined,
    context,
  );
  expect(described.details).toMatchObject({ operation: 'gpu_tool.tools.describe' });
  const payload = JSON.parse((described.content[0] as { text: string }).text) as {
    fingerprint: string;
    data: {
      input_schema: { properties: Record<string, unknown>; required: string[] };
      host_supplied_identity: string[];
    };
  };
  expect(payload.fingerprint).toBe(context.gpuBinding!.definitionsFingerprint);
  expect(payload.data.input_schema.properties).not.toHaveProperty('session_id');
  expect(payload.data.input_schema.required).not.toContain('session_id');
  expect(payload.data.host_supplied_identity).toEqual(['session_id']);
  expect(payload.data).not.toHaveProperty('risk');
  expect(definition.input_schema.properties).toHaveProperty('session_id');
});
it('signs the image published under its derived name and reports the requested path in the invocation', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gpu-export-'));
  try {
    const requestPath = path.join(root, 'image.jpeg');
    const published = path.join(root, 'image.png');
    const exporter: GpuOperationDefinition = {
      ...definition,
      name: 'export.texture',
      namespace: 'export',
      effects: ['replay_position', 'artifact_write'],
      path_inputs: [{ name: 'output_path', access: 'write' }],
      input_schema: {
        properties: { session_id: { type: 'string' }, output_path: { type: 'string' } },
        additionalProperties: false,
      },
    };
    const bound = {
      ...context,
      projectRootPath: root,
      gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [exporter], lease),
    };
    const args = { output_path: requestPath };
    const operation = exporter.name;
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0]);
    mock.execute.mockImplementation(async (_verb, argv: string[]) => {
      if (argv[0] === 'session.get_context') return editEntrySnapshot;
      const staged = JSON.parse(argv[2]!).output_path;
      expect(path.basename(staged)).toBe('image.jpeg');
      expect(staged).not.toBe(requestPath);
      const actual = path.join(path.dirname(staged), 'image.png');
      writeFileSync(actual, png);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          result_kind: operation,
          meta: { process_identity: processIdentity },
          data: { saved_path: actual, resolved_event_id: 11 },
          artifacts: [actual],
        }),
      };
    });
    const result = await executeGpuOperation(
      { operation, args, experimentId: 'experiment' },
      'export',
      undefined,
      bound,
    );
    expect(mock.write.mock.calls[0]?.[0]).toMatchObject({
      args,
      result: { saved_path: published },
      evidence: { kind: 'measurement', method: 'image', values: { bytes: png.length } },
    });
    const message = JSON.parse((result.content[0] as { text: string }).text);
    expect(message.result.artifacts).toEqual([published]);
    expect(message.invocation.args.output_path).toBe(requestPath);
    expect(readFileSync(published)).toEqual(png);
    await expect(
      executeGpuOperation({ operation, args, experimentId: 'experiment' }, 'colliding', undefined, bound),
    ).rejects.toThrow(/already exists/);
    expect(mock.write).toHaveBeenCalledTimes(1);
    expect(mock.observe).toHaveBeenCalledTimes(2);
    expect(mock.quarantine).not.toHaveBeenCalled();
    expect(readdirSync(root)).toEqual(['image.png']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('ranks the named native export above a loosely described output operation', async () => {
  const exportTexture: GpuOperationDefinition = {
    ...definition,
    name: 'export.texture',
    namespace: 'export',
    description: '导出纹理；省略显示控制时使用原生 SaveTexture。',
    returns_raw: 'native PNG image_width image_height',
  };
  const observe: GpuOperationDefinition = {
    ...definition,
    name: 'session.observe',
    namespace: 'session',
    description: 'Apply an event and export its texture native output image.',
  };
  const bound = {
    ...context,
    gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [observe, exportTexture], lease),
  };
  const result = await executeGpuOperation(
    { discovery: { kind: 'search', query: 'export texture native', limit: 2 } },
    'find',
    undefined,
    bound,
  );
  const payload = JSON.parse((result.content[0] as { text: string }).text) as {
    data: { matches: Array<{ name: string }>; total: number };
  };
  expect(payload.data.matches.map((item) => item.name)).toEqual(['export.texture', 'session.observe']);
  expect(payload.data.total).toBe(2);
  expect(mock.execute).not.toHaveBeenCalled();
});
it('discovers experiment evidence capabilities from the frozen catalog without executing native operations', async () => {
  const ordinary: GpuOperationDefinition = {
    ...definition,
    name: 'texture.get_pixel_value',
    namespace: 'texture',
    description: 'Read a pixel',
    evidence_kind: null,
  };
  const bound = {
    ...context,
    gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [ordinary, definition], lease),
  };
  const result = await executeGpuOperation(
    { discovery: { kind: 'search', query: 'measurement', limit: 8 } },
    'find',
    undefined,
    bound,
  );
  const payload = JSON.parse((result.content[0] as { text: string }).text);
  expect(payload.data.matches).toEqual([
    expect.objectContaining({ name: definition.name, evidence_kind: 'measurement' }),
  ]);
  expect(mock.execute).not.toHaveBeenCalled();
  expect(mock.write).not.toHaveBeenCalled();
});
it('runs an operation without evidence capability as an ordinary read and notes it signs nothing', async () => {
  const ordinary: GpuOperationDefinition = {
    ...definition,
    name: 'texture.get_pixel_value',
    namespace: 'texture',
    evidence_kind: null,
  };
  const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [ordinary], lease) };
  mock.execute.mockResolvedValueOnce(editEntrySnapshot).mockResolvedValueOnce({
    exitCode: 0,
    stdout: JSON.stringify({ ok: true, result_kind: ordinary.name, data: { value: 1 } }),
  });
  const result = await executeGpuOperation(
    { operation: ordinary.name, args: {}, experimentId: 'experiment' },
    'read',
    undefined,
    bound,
  );
  const payload = JSON.parse((result.content[0] as { text: string }).text);
  expect(payload.notes).toEqual([expect.stringMatching(/experimentId experiment was ignored.*signs no receipt/)]);
  expect(payload.receipt).toBeUndefined();
  expect(mock.write).not.toHaveBeenCalled();
  expect(mock.quarantine).not.toHaveBeenCalled();
});
it('keeps partial catalog matches visible when a broad query spans two operation names', async () => {
  const actions: GpuOperationDefinition = {
    ...definition,
    name: 'event.get_action_details',
    namespace: 'event',
    description: '读取事件详情',
  };
  const pipeline: GpuOperationDefinition = {
    ...definition,
    name: 'pipeline.get_state',
    namespace: 'pipeline',
    description: '读取管线状态',
  };
  const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [actions, pipeline], lease) };
  const result = await executeGpuOperation(
    { discovery: { kind: 'search', query: 'action details pipeline state', limit: 8 } },
    'find',
    undefined,
    bound,
  );
  const payload = JSON.parse((result.content[0] as { text: string }).text) as {
    data: { matches: Array<{ name: string }>; total: number };
  };
  expect(payload.data.matches.map((item) => item.name)).toEqual(['event.get_action_details', 'pipeline.get_state']);
  expect(payload.data.total).toBe(2);
});
it.each(['session.clear_context', 'texture.invented'])(
  'rejects unknown or unauthorized %s before execution',
  async (operation) => {
    await expect(executeGpuOperation({ operation, args: {} }, 'call', undefined, context)).rejects.toThrow(
      /DENIED|TOOL_ARGUMENTS_INVALID/,
    );
    expect(mock.execute).not.toHaveBeenCalled();
    expect(mock.quarantine).not.toHaveBeenCalled();
  },
);
it('rejects fake measurement success rather than signing zero/empty evidence', async () => {
  mock.execute.mockResolvedValueOnce(editEntrySnapshot);
  mock.execute.mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify({ ok: true, result_kind: input.operation, data: { duration_ms: 0 } }),
  });
  await expect(executeGpuOperation(input, 'call', undefined, context)).rejects.toThrow(/EVIDENCE_INVALID/);
  expect(mock.write).not.toHaveBeenCalled();
});

it.each([11, 12])('verifies temporary replay restoration against context, after=%s', async (afterEvent) => {
  const query: GpuOperationDefinition = {
    ...definition,
    name: 'buffer.get_data',
    effects: ['replay_position_temporary'],
    evidence_kind: null,
  };
  const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
  const snapshot = (event: number) => ({
    exitCode: 0,
    stdout: JSON.stringify({
      ok: true,
      result_kind: 'session.get_context',
      meta: { process_identity: processIdentity },
      data: {
        context_id: lease.contextId,
        current_session_id: 'native-replay',
        runtime: { active_event_id: event },
        sessions: [{ session_id: 'native-replay', capture_file_id: 'native-capture', shader_replacements: [] }],
      },
    }),
  });
  mock.execute.mockReset();
  mock.execute
    .mockResolvedValueOnce(snapshot(11))
    .mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        result_kind: query.name,
        data: {
          session_id: 'native-replay',
          replay_state_restored: true,
          restored_event_id: 11,
        },
      }),
    })
    .mockResolvedValueOnce(snapshot(afterEvent));
  const result = executeGpuOperation({ operation: query.name, args: {} }, 'read', undefined, bound);
  if (afterEvent === 11) {
    await expect(result).resolves.toBeDefined();
    expect(mock.quarantine).not.toHaveBeenCalled();
  } else {
    await expect(result).rejects.toThrow(/restoration/);
    expect(mock.quarantine).toHaveBeenCalled();
  }
  expect(mock.execute).toHaveBeenCalledTimes(3);
  expect(mock.observe).not.toHaveBeenCalled();
  expect(mock.write).not.toHaveBeenCalled();
});

it.each([11, 12])(
  'proves the position of a frame analysis, which claims no restoration, by reading it back, after=%s',
  async (afterEvent) => {
    const analysis: GpuOperationDefinition = {
      ...definition,
      name: 'graph.get_render_graph',
      namespace: 'graph',
      effects: ['replay_position_temporary'],
      evidence_kind: null,
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [analysis], lease) };
    const moved = JSON.parse(editEntrySnapshot.stdout) as { data: { runtime: { active_event_id: number } } };
    moved.data.runtime.active_event_id = afterEvent;
    mock.execute.mockReset();
    mock.execute
      .mockResolvedValueOnce(editEntrySnapshot)
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, result_kind: analysis.name, data: { session_id: 'native-replay' } }),
      })
      .mockResolvedValue({ exitCode: 0, stdout: JSON.stringify(moved) });
    const result = executeGpuOperation({ operation: analysis.name, args: {} }, 'graph', undefined, bound);
    if (afterEvent === 11) {
      await expect(result).resolves.toBeDefined();
      expect(mock.quarantine).not.toHaveBeenCalled();
    } else {
      await expect(result).rejects.toThrow(/restoration/);
      expect(mock.quarantine).toHaveBeenCalled();
    }
  },
);

it.each([
  { after: 11, proofEvent: 11, quarantined: false },
  { after: 12, proofEvent: 11, quarantined: true },
  { after: 11, proofEvent: 12, quarantined: true },
])(
  'verifies failed screenshot target restoration against the owning replay: %j',
  async ({ after, proofEvent, quarantined }) => {
    const screenshot: GpuOperationDefinition = {
      ...definition,
      name: 'export.screenshot',
      namespace: 'export',
      effects: ['replay_position', 'artifact_write'],
      evidence_kind: null,
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [screenshot], lease) };
    const snapshot = (event: number) => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        result_kind: 'session.get_context',
        meta: { process_identity: processIdentity },
        data: {
          context_id: lease.contextId,
          current_session_id: 'native-replay',
          runtime: { active_event_id: event },
          sessions: [{ session_id: 'native-replay', capture_file_id: 'native-capture', shader_replacements: [] }],
        },
      }),
    });
    mock.execute.mockReset();
    mock.execute
      .mockResolvedValueOnce(snapshot(11))
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: JSON.stringify({
          schema_version: '3.0.0',
          result_kind: screenshot.name,
          ok: false,
          error: {
            code: 'preview_event_output_unavailable',
            category: 'runtime',
            message: 'No target',
            details: {
              context_id: lease.contextId,
              session_id: 'native-replay',
              failure_stage: 'resolve_visual_target',
              replay_state_restored: true,
              restored_event_id: proofEvent,
              artifact_write_attempted: false,
            },
          },
        }),
      })
      .mockResolvedValueOnce(snapshot(after));
    await expect(
      executeGpuOperation({ operation: screenshot.name, args: {} }, 'shot', undefined, bound),
    ).rejects.toThrow(/preview_event_output_unavailable/);
    expect(mock.quarantine).toHaveBeenCalledTimes(quarantined ? 1 : 0);
    expect(mock.write).not.toHaveBeenCalled();
    expect(mock.execute).toHaveBeenCalledTimes(proofEvent === 11 ? 3 : 2);
  },
);

it.each([
  { after: 1248, proofEvent: 1248, quarantined: false },
  { after: 3029, proofEvent: 1248, quarantined: true },
  { after: 1248, proofEvent: 3029, quarantined: true },
])(
  'verifies failed shader-source binding restoration against the owning replay: %j',
  async ({ after, proofEvent, quarantined }) => {
    const source: GpuOperationDefinition = {
      ...definition,
      name: 'shader.get_source',
      namespace: 'shader',
      input_schema: {
        type: 'object',
        properties: { session_id: { type: 'string' }, event_id: { type: 'integer' } },
        required: ['session_id'],
        additionalProperties: false,
      },
      effects: ['replay_position'],
      evidence_kind: null,
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [source], lease) };
    const snapshot = (event: number) => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        result_kind: 'session.get_context',
        meta: { process_identity: processIdentity },
        data: {
          context_id: lease.contextId,
          current_session_id: 'native-replay',
          runtime: { active_event_id: event },
          sessions: [{ session_id: 'native-replay', capture_file_id: 'native-capture', shader_replacements: [] }],
        },
      }),
    });
    mock.execute.mockReset();
    mock.execute
      .mockResolvedValueOnce(snapshot(1248))
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: JSON.stringify({
          schema_version: '3.0.0',
          result_kind: source.name,
          ok: false,
          error: {
            code: 'shader_binding_lookup_failed',
            category: 'runtime',
            message: 'No PS bound',
            details: {
              context_id: lease.contextId,
              session_id: 'native-replay',
              resolved_event_id: 3029,
              failure_stage: 'resolve_binding',
              failure_reason: 'stage_unbound',
              replay_state_restored: true,
              restored_event_id: proofEvent,
            },
          },
        }),
      })
      .mockResolvedValueOnce(snapshot(after));
    await expect(
      executeGpuOperation({ operation: source.name, args: { event_id: 3029 } }, 'source', undefined, bound),
    ).rejects.toThrow(/shader_binding_lookup_failed/);
    expect(mock.quarantine).toHaveBeenCalledTimes(quarantined ? 1 : 0);
    expect(mock.write).not.toHaveBeenCalled();
    expect(mock.execute).toHaveBeenCalledTimes(proofEvent === 1248 ? 3 : 2);
  },
);

it.each(['process', 'replacement', 'missing-identity'])(
  'quarantines restored-event proof when %s changed',
  async (drift) => {
    const source: GpuOperationDefinition = {
      ...definition,
      name: 'shader.get_source',
      namespace: 'shader',
      effects: ['replay_position'],
      evidence_kind: null,
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [source], lease) };
    const snapshot = (after: boolean) => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        result_kind: 'session.get_context',
        meta: {
          process_identity:
            after && drift === 'missing-identity'
              ? { status: 'unavailable' }
              : after && drift === 'process'
                ? { ...processIdentity, worker: { ...processIdentity.worker, pid: 99 } }
                : processIdentity,
        },
        data: {
          context_id: lease.contextId,
          current_session_id: 'native-replay',
          runtime: { active_event_id: 11 },
          sessions: [
            {
              session_id: 'native-replay',
              capture_file_id: 'native-capture',
              shader_replacements: after && drift === 'replacement' ? [{ replacement_id: 'changed' }] : [],
            },
          ],
        },
      }),
    });
    mock.execute.mockReset();
    mock.execute
      .mockResolvedValueOnce(snapshot(false))
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: JSON.stringify({
          schema_version: '3.0.0',
          result_kind: source.name,
          ok: false,
          error: {
            code: 'shader_binding_lookup_failed',
            category: 'runtime',
            message: 'No PS',
            details: {
              context_id: lease.contextId,
              session_id: 'native-replay',
              failure_stage: 'resolve_binding',
              failure_reason: 'stage_unbound',
              replay_state_restored: true,
              restored_event_id: 11,
            },
          },
        }),
      })
      .mockResolvedValueOnce(snapshot(true));
    const failure = await executeGpuOperation({ operation: source.name, args: {} }, 'source', undefined, bound).catch(
      (error) => error,
    );
    expect(failure.deliveryResult.details.mainValidation).toEqual({
      preservationVerified: false,
      leaseState: 'quarantined',
    });
    expect(mock.quarantine).toHaveBeenCalledOnce();
    expect(mock.write).not.toHaveBeenCalled();
  },
);

it.each([
  { attempted: false, after: 11, retained: true },
  { attempted: false, after: 19, retained: false },
  { attempted: true, after: 11, retained: false },
])(
  'retains an unsupported shader edit only after validating restoration: %j',
  async ({ attempted, after, retained }) => {
    const edit: GpuOperationDefinition = {
      ...definition,
      name: 'shader.edit_and_replace',
      namespace: 'shader',
      effects: ['replay_position', 'shader_replacement'],
      evidence_kind: 'intervention',
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [edit], lease) };
    const snapshot = (event: number) => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        result_kind: 'session.get_context',
        meta: { process_identity: processIdentity },
        data: {
          context_id: lease.contextId,
          current_session_id: 'native-replay',
          runtime: { active_event_id: event },
          sessions: [{ session_id: 'native-replay', capture_file_id: 'native-capture', shader_replacements: [] }],
        },
      }),
    });
    mock.execute.mockReset();
    mock.execute
      .mockResolvedValueOnce(snapshot(11))
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: JSON.stringify({
          schema_version: '3.0.0',
          result_kind: edit.name,
          ok: false,
          error: {
            code: 'shader_source_target_read_only',
            category: 'validation',
            message: 'Unsupported encoding',
            details: {
              context_id: lease.contextId,
              session_id: 'native-replay',
              failure_stage: 'validate_edit_plan',
              failure_reason: 'source_encoding_not_safely_replaceable',
              replacement_attempted: attempted,
              replay_state_restored: true,
              restored_event_id: 11,
            },
          },
        }),
      })
      .mockResolvedValueOnce(snapshot(after));
    const failure = await executeGpuOperation({ operation: edit.name, args: {} }, 'edit', undefined, bound).catch(
      (error) => error,
    );
    expect(failure.deliveryResult.details.mainValidation).toEqual({
      preservationVerified: retained,
      leaseState: retained ? 'retained' : 'quarantined',
    });
    expect(mock.quarantine).toHaveBeenCalledTimes(retained ? 0 : 1);
    expect(mock.write).not.toHaveBeenCalled();
  },
);

it.each([
  { name: 'texture.get_pixel_history', namespace: 'texture', after: 11 },
  { name: 'texture.get_pixel_history', namespace: 'texture', after: 19 },
  { name: 'shader_debug.start', namespace: 'shader', after: 11 },
  { name: 'shader_debug.start', namespace: 'shader', after: 19 },
])(
  'retains an unavailable Pixel History lease only after verifying restored event: %j',
  async ({ name, namespace, after }) => {
    const query: GpuOperationDefinition = {
      ...definition,
      name,
      namespace,
      input_schema: {
        type: 'object',
        properties: { session_id: { type: 'string' } },
        required: ['session_id'],
        additionalProperties: false,
      },
      effects: ['replay_position'],
      evidence_kind: null,
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
    const snapshot = (event: number) => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        result_kind: 'session.get_context',
        meta: { process_identity: processIdentity },
        data: {
          context_id: lease.contextId,
          current_session_id: 'native-replay',
          runtime: { active_event_id: event },
          sessions: [{ session_id: 'native-replay', capture_file_id: 'native-capture', shader_replacements: [] }],
        },
      }),
    });
    mock.execute.mockReset();
    mock.execute
      .mockResolvedValueOnce(snapshot(11))
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: JSON.stringify({
          schema_version: '3.0.0',
          result_kind: query.name,
          ok: false,
          error: {
            code: 'pixel_history_unsupported_input_attachment',
            category: 'capability',
            message: 'Unavailable',
            details: {
              context_id: lease.contextId,
              session_id: 'native-replay',
              failure_stage: 'validate_input_attachment',
              replay_state_restored: true,
              restored_event_id: 11,
            },
          },
        }),
      })
      .mockResolvedValueOnce(snapshot(after));
    const failure = await executeGpuOperation({ operation: query.name, args: {} }, 'history', undefined, bound).catch(
      (error) => error,
    );
    expect(failure.deliveryResult.details).toMatchObject({
      nativeFailure: { code: 'pixel_history_unsupported_input_attachment', category: 'capability' },
      mainValidation: { preservationVerified: after === 11, leaseState: after === 11 ? 'retained' : 'quarantined' },
    });
    expect(mock.quarantine).toHaveBeenCalledTimes(after === 11 ? 0 : 1);
    // The model is told why a retry cannot help and which equivalent reads remain.
    expect(failure.message).toContain('cannot inspect the input attachment');
  },
);

it.each([
  ...['get_data', 'get_region_values', 'get_histogram', 'compute_stats', 'diff'].map((name) => ({
    name: `texture.${name}`,
    code: 'texture_readback_decode_failed',
    category: 'validation',
    after: 11,
    retained: true,
  })),
  {
    name: 'texture.get_region_values',
    code: 'texture_readback_decode_failed',
    category: 'validation',
    after: 19,
    retained: false,
  },
  { name: 'texture.get_region_values', code: 'replay_fatal_error', category: 'runtime', after: 11, retained: false },
])(
  'retains a failed texture read only after verified replay restoration: %j',
  async ({ name, code, category, after, retained }) => {
    const query: GpuOperationDefinition = { ...definition, name, namespace: 'texture', evidence_kind: null };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
    const snapshot = (event: number) => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        result_kind: 'session.get_context',
        meta: { process_identity: processIdentity },
        data: {
          context_id: lease.contextId,
          current_session_id: 'native-replay',
          runtime: { active_event_id: event },
          sessions: [{ session_id: 'native-replay', capture_file_id: 'native-capture', shader_replacements: [] }],
        },
      }),
    });
    mock.execute.mockReset();
    mock.execute
      .mockResolvedValueOnce(snapshot(11))
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: JSON.stringify({
          schema_version: '3.0.0',
          result_kind: query.name,
          ok: false,
          error: {
            code,
            category,
            message: 'Texture read failed',
            details: {
              context_id: lease.contextId,
              session_id: 'native-replay',
              failure_stage: 'decode_texture_readback',
              replay_state_restored: true,
              restored_event_id: 11,
              ...(code === 'replay_fatal_error' ? { recovery_required: true } : {}),
            },
          },
        }),
      })
      .mockResolvedValueOnce(snapshot(after));
    const failure = await executeGpuOperation({ operation: query.name, args: {} }, 'region', undefined, bound).catch(
      (error) => error,
    );
    expect(failure.deliveryResult.details.mainValidation).toEqual({
      preservationVerified: retained,
      leaseState: retained ? 'retained' : 'quarantined',
    });
    expect(mock.quarantine).toHaveBeenCalledTimes(retained ? 0 : 1);
  },
);

it.each([false, true])(
  'retains the lease after stale-debug rejection on a no-effect proof or a verified entry: effectsAttempted=%s',
  async (effectsAttempted) => {
    const debug: GpuOperationDefinition = {
      ...definition,
      name: 'shader_debug.get_state',
      namespace: 'shader',
      evidence_kind: null,
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [debug], lease) };
    mock.execute.mockResolvedValueOnce(editEntrySnapshot);
    mock.execute.mockResolvedValueOnce({
      exitCode: 1,
      stdout: JSON.stringify({
        schema_version: '3.0.0',
        result_kind: debug.name,
        ok: false,
        error: {
          code: 'shader_debug_handle_invalid',
          category: 'validation',
          message: 'Stale debugger handle',
          details: { effects_attempted: effectsAttempted, context_preserved: true },
        },
      }),
    });
    const failure = await executeGpuOperation({ operation: debug.name, args: {} }, 'debug', undefined, bound).catch(
      (error) => error,
    );
    expect(failure.message).toMatch(/shader_debug_handle_invalid/);
    expect(failure.deliveryResult.details.mainValidation).toEqual({
      preservationVerified: true,
      leaseState: 'retained',
      ...(effectsAttempted ? { basis: 'position-verified' } : {}),
    });
    // The entry read and the operation; without GPU Tool's no-effect proof the entry is read again.
    expect(mock.execute).toHaveBeenCalledTimes(effectsAttempted ? 3 : 2);
    expect(mock.quarantine).not.toHaveBeenCalled();
    expect(mock.write).not.toHaveBeenCalled();
  },
);

it.each([
  { after: 11, proofEvent: 11, contextId: 'owned-context', sessionId: 'native-replay', quarantined: false },
  { after: 12, proofEvent: 11, contextId: 'owned-context', sessionId: 'native-replay', quarantined: true },
  { after: 11, proofEvent: 12, contextId: 'owned-context', sessionId: 'native-replay', quarantined: true },
  { after: 11, proofEvent: 11, contextId: 'foreign', sessionId: 'native-replay', quarantined: true },
  { after: 11, proofEvent: 11, contextId: 'owned-context', sessionId: 'foreign', quarantined: true },
])(
  'verifies constant-buffer failure restoration without issuing evidence: %j',
  async ({ after, proofEvent, contextId, sessionId, quarantined }) => {
    const buffer: GpuOperationDefinition = {
      ...definition,
      name: 'shader.get_constant_buffer_contents',
      namespace: 'shader',
      input_schema: {
        type: 'object',
        properties: { session_id: { type: 'string' }, event_id: { type: 'integer' } },
        required: ['session_id'],
        additionalProperties: false,
      },
      effects: ['replay_position'],
      evidence_kind: null,
    };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [buffer], lease) };
    const snapshot = (event: number) => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        result_kind: 'session.get_context',
        meta: { process_identity: processIdentity },
        data: {
          context_id: lease.contextId,
          current_session_id: 'native-replay',
          runtime: { active_event_id: event },
          sessions: [{ session_id: 'native-replay', capture_file_id: 'native-capture', shader_replacements: [] }],
        },
      }),
    });
    mock.execute.mockReset();
    mock.execute
      .mockResolvedValueOnce(snapshot(11))
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: JSON.stringify({
          schema_version: '3.0.0',
          result_kind: buffer.name,
          ok: false,
          error: {
            code: 'constant_buffer_data_unavailable',
            category: 'runtime',
            message: 'No buffer data',
            details: {
              context_id: contextId,
              session_id: sessionId,
              failure_stage: 'decode_constant_buffer',
              failure_reason: 'slot_unavailable',
              replay_state_restored: true,
              restored_event_id: proofEvent,
            },
          },
        }),
      })
      .mockResolvedValueOnce(snapshot(after));
    await expect(
      executeGpuOperation({ operation: buffer.name, args: { event_id: 19 } }, 'buffer', undefined, bound),
    ).rejects.toThrow(/constant_buffer_data_unavailable/);
    expect(mock.quarantine).toHaveBeenCalledTimes(quarantined ? 1 : 0);
    expect(mock.write).not.toHaveBeenCalled();
    expect(mock.observe).not.toHaveBeenCalled();
  },
);

describe('stuck and cancelled operations', () => {
  it('quarantines a stuck operation with its native cause and hands the model the stuck failure', async () => {
    mock.execute.mockResolvedValueOnce({
      exitCode: 1,
      stdout: JSON.stringify({
        schema_version: '3.0.0',
        result_kind: input.operation,
        ok: false,
        error: {
          code: 'worker_stuck',
          category: 'runtime',
          message: 'Worker reported no progress (no_progress); it was terminated',
          details: {
            failure_stage: 'worker_exec',
            reason: 'no_progress',
            outcome: 'unknown',
            worker: { pid: 32, start_generation: 'windows-filetime:200' },
            worker_exit_confirmed: true,
            replay_requires_restart: true,
            stack_log: { path: 'worker.log', tail: 'Thread 0x1' },
            trace_id: 't',
            request_id: 'r',
            last_progress: { stage: null, native_call: null, at_ms: null },
            no_progress_ms: 300_000,
          },
        },
      }),
    });
    const failure = await executeGpuOperation(input, 'stuck', undefined, context).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'GPU_OPERATION_STUCK', params: { operation: input.operation } });
    expect(mock.quarantine).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'session',
      expectedVersion: 7,
      operation: input.operation,
      nativeArgs: { session_id: 'native-replay' },
      cause: 'worker_stuck',
      reason: expect.stringContaining('outcome is uncertain'),
    });
    const delivered = (failure as { deliveryResult?: { details: Record<string, unknown> } }).deliveryResult?.details;
    expect(delivered).toMatchObject({
      nativeFailure: { code: 'worker_stuck', details: { reason: 'no_progress', replay_requires_restart: true } },
      mainValidation: { preservationVerified: false, leaseState: 'quarantined' },
    });
  });

  it.each([
    [
      'a settled receipt',
      { status: 'settled', outcome: 'terminated', traceId: 't', settledAtMs: 1, workerExit: { exitConfirmed: true } },
      'GPU Tool terminated; worker exit confirmed',
    ],
    ['an unconfirmed receipt', { status: 'unconfirmed', reason: 'daemon cancel timed out' }, 'daemon cancel timed out'],
  ])('records %s when the turn is cancelled during the operation', async (_case, cancellation, recorded) => {
    const controller = new AbortController();
    mock.execute.mockImplementationOnce(async () => {
      controller.abort();
      return {
        exitCode: 1,
        stdout: JSON.stringify({
          schema_version: '3.0.0',
          result_kind: input.operation,
          ok: false,
          error: {
            code: 'operation_cancelled',
            category: 'runtime',
            message: `${input.operation} was cancelled`,
            details: { failure_stage: 'running', reason: 'cancel_requested', outcome: 'cancelled' },
          },
        }),
        cancellation,
      };
    });
    await expect(executeGpuOperation(input, 'cancelled', controller.signal, context)).rejects.toThrow();
    expect(mock.quarantine).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        operation: input.operation,
        cause: 'GPU_OPERATION_CANCELLED',
        reason: expect.stringContaining(recorded),
      }),
    );
    expect(mock.write).not.toHaveBeenCalled();
  });

  it('keeps the lease when a pure read is cancelled and GPU Tool settles it with its worker still running', async () => {
    const query: GpuOperationDefinition = { ...definition, name: 'resource.list', effects: [], evidence_kind: null };
    const bound = { ...context, gpuBinding: freezeGpuTurnBinding(context.gpuBinding!.cli, [query], lease) };
    const controller = new AbortController();
    mock.execute.mockImplementationOnce(async () => {
      controller.abort();
      return {
        exitCode: 1,
        stdout: JSON.stringify({
          schema_version: '3.0.0',
          result_kind: query.name,
          ok: false,
          error: {
            code: 'operation_cancelled',
            category: 'runtime',
            message: `${query.name} was cancelled`,
            details: { failure_stage: 'running', reason: 'cancel_requested', outcome: 'cancelled' },
          },
        }),
        cancellation: { status: 'settled', outcome: 'cancelled', traceId: 't', settledAtMs: 1 },
      };
    });
    await expect(
      executeGpuOperation({ operation: query.name, args: {} }, 'cancelled-read', controller.signal, bound),
    ).rejects.toThrow();
    expect(mock.quarantine).not.toHaveBeenCalled();
  });
});
