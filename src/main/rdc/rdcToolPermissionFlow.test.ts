import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { DEFAULT_RDC_CLI_INVOKER } from '@shared/constants/appSettingsDefaults';
import { AgentSlotRegistry } from '../agent-runtime/orchestration/AgentSlotRegistry';
import { DeferredToolActivationTracker } from '../agent-runtime/orchestration/DeferredToolActivationTracker';
import { RuntimeToolAssembly } from '../agent-runtime/orchestration/RuntimeToolAssembly';
import { ToolExecutorFactory } from '../agent-runtime/orchestration/ToolExecutorFactory';
import { TurnHandle } from '../agent-runtime/orchestration/TurnCoordinator';
import { createTurnPermissionReview } from '../agent-runtime/orchestration/TurnPermissionReview';
import { registerRdcShellBaseline } from '../agent-runtime/permissions/AgentPermissionPolicy';
import { registerAdmissionAdapter } from '../agent-runtime/permissions/PermissionAdmission';
import { agentToolApprovalRequestService } from '../agent-runtime/permissions/AgentToolApprovalRequestService';
import { shellTool } from '../agent-runtime/tools/primitives/ShellTool';
import { appPathService } from '../runtime/AppPathService';
import { auditLog } from '../runtime/AuditLog';
import { runtimePermissionStateService } from '../runtime/RuntimePermissionStateService';
import { sessionRecordStore } from '../sessions/store/sessionStores';
import { secretStorageService } from '../settings/settings-core/SecretStorageService';
import { rdcCliInvokerService } from './RdcCliInvokerService';
import { rdcExecutionReceipts } from './RdcExecutionReceipts';
import { setRdcInteractionLock } from './RdcOperationCoordinator';
import { setRdcRuntimeContextForSession } from './RdcRuntimeContextRegistry';
import { bindRdcTurn, freezeRdcTurnBinding } from './RdcTurnBindings';
import { createRdcAdmissionAdapter } from './rdcAdmission';
import { evaluateRdcShellBaseline } from './rdcShellPermission';
import type { RdcOperationDefinition } from './RdcOperationCatalog';
import type { EffectiveRuntimePlan } from '../agent-runtime/EffectiveRuntimePlan';
import type { AgentTurnRun } from '../agent-runtime/orchestration/AgentTurnRunner';
import type { PermissionReviewer } from '../agent-runtime/permissions/PermissionReviewRuntime';
import type { AgentTool } from '../agent-runtime/agent/AgentTool';

registerRdcShellBaseline(evaluateRdcShellBaseline);
registerAdmissionAdapter(createRdcAdmissionAdapter());

function definition(operation: string, evidence_kind: RdcOperationDefinition['evidence_kind'], properties = {}) {
  return {
    name: operation,
    namespace: 'fixture',
    description: operation,
    scope: 'replay',
    effects: evidence_kind === 'measurement' ? [] : ['shader_replacement'],
    evidence_kind,
    path_inputs: [],
    prerequisites: [{ requires: 'session_id' }],
    input_schema: {
      type: 'object',
      required: ['session_id', ...Object.keys(properties)],
      properties: { session_id: { type: 'string' }, ...properties },
      additionalProperties: false,
    },
    execution_budget: {
      rule: 'no_progress',
      default_no_progress_ms: 60_000,
      min_no_progress_ms: 30_000,
      max_no_progress_ms: 3_600_000,
    },
  } satisfies RdcOperationDefinition;
}

const measure = definition('rd.fixture.measure', 'measurement');
const change = definition('rd.fixture.change', 'intervention', {
  event_id: { type: 'integer' },
  source_text: { type: 'string' },
  expected_source_hash: { type: 'string' },
});
const revert = definition('rd.fixture.revert', 'rollback', { replacement_id: { type: 'string' } });

it.each(['auto-review', 'default'] as const)(
  'runs five restored interventions through the General tool executor in %s',
  async (mode) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'rdc-tool-permission-'));
    const sessionId = 'tool-permission-' + mode;
    const projectId = 'project',
      turnId = 'turn';
    const turn = new TurnHandle({ sessionKey: sessionId, turnId, generation: 1 });
    const lease = setRdcRuntimeContextForSession(
      sessionId,
      {
        contextId: sessionId,
        backend: 'local',
        runtimeOwner: sessionId,
        ownerLeaseId: 'lease',
        replaySessionId: 'replay',
        captureFileId: 'capture',
        updatedAt: Date.now(),
      },
      { projectId },
    );
    setRdcInteractionLock(sessionId, turnId, true);
    const plan = {
      accessCeiling: 'full',
      toolAllowlist: ['shell'],
      routeCapability: { visionInputMode: 'disabled' },
      permissionConstraints: {
        readableRoots: [],
        writableRoots: [],
        allowedCommandPrefixes: [],
        deniedCommandPrefixes: [],
      },
    } as unknown as EffectiveRuntimePlan;
    bindRdcTurn(
      plan,
      freezeRdcTurnBinding(
        { ...DEFAULT_RDC_CLI_INVOKER, enabled: true, command: 'fixture', noProgressTimeoutMs: 60_000 },
        [measure, change, revert],
        lease,
      ),
    );
    runtimePermissionStateService.initialize(mode);
    runtimePermissionStateService.commitMode(mode);
    try {
      vi.spyOn(appPathService, 'getUserRdcRoot').mockReturnValue(directory);
      vi.spyOn(sessionRecordStore, 'readSession').mockReturnValue({
        projectId,
        sessionId,
        sessionPath: directory,
        title: 'Fixture',
        goal: '',
        createdAt: 1,
        updatedAt: 1,
      });
      vi.spyOn(sessionRecordStore, 'getSessionAttachmentsDir').mockReturnValue(path.join(directory, 'attachments'));
      vi.spyOn(secretStorageService, 'getSecret').mockReturnValue('isolated-fixture-signing-key');
      const audit = vi.spyOn(auditLog, 'record').mockImplementation(() => {});
      const manual = vi
        .spyOn(agentToolApprovalRequestService, 'request')
        .mockRejectedValue(new Error('Unexpected approval card'));
      const reviewer = vi.fn<PermissionReviewer>();
      let applied = 0,
        active: string | null = null;
      vi.spyOn(rdcCliInvokerService, 'executeCLI').mockImplementation(async (_command, args) => {
        const operation = args![0],
          input = JSON.parse(args![2]!) as Record<string, unknown>;
        let data: Record<string, unknown>;
        if (operation === measure.name) {
          data = { event_durations: [{ event_id: 42, duration_us: active ? 3 : 1 }] };
        } else if (operation === change.name) {
          expect(active).toBeNull();
          active = 'replacement-' + ++applied;
          const replacement = { replacement_id: active, status: 'applied' };
          data = { ...replacement, replacement, resolved_event_id: input.event_id };
        } else {
          expect(operation).toBe(revert.name);
          expect(input.replacement_id).toBe(active);
          data = { replacement_id: active, reverted: true };
          active = null;
        }
        return {
          exitCode: 0,
          stderr: '',
          duration_ms: 1,
          stdout: JSON.stringify({
            ok: true,
            result_kind: operation,
            data,
            meta: {
              process_identity: {
                status: 'available',
                daemon: { pid: 1, start_generation: 'windows-filetime:1' },
                worker: { pid: 2, start_generation: 'windows-filetime:2' },
              },
            },
          }),
        };
      });
      const factory = new ToolExecutorFactory({
        slots: new AgentSlotRegistry(),
        deferredActivation: new DeferredToolActivationTracker(),
        activeTurns: { getActiveTurn: () => turn },
        toolPolicy: new RuntimeToolAssembly({} as never),
        tools: {
          resolveRuntimeTools: () => ({ toolMap: new Map<string, AgentTool>([['shell', shellTool]]), definitions: [] }),
        },
      });
      const executors = [null, { investigation: { mission: 'debugger' } }].map((approvedExecution) => {
        const review = createTurnPermissionReview({
          input: { projectId, agentId: 'general' },
          executionScopeId: sessionId,
          turnHandle: turn,
          preparedRuntime: { effectivePlan: plan, approvedExecution },
        } as unknown as AgentTurnRun);
        return factory.createToolExecutor('general', ['shell'], sessionId, {
          ...review,
          reviewPermission: reviewer,
          effectivePlan: plan,
          sessionId,
          turnId,
          projectId,
          projectRootPath: directory,
          eventContext: { sessionId, turnId },
        });
      });
      let callId = 0;
      for (let i = 0; i < 5; ++i) {
        const executor = executors[i % executors.length]!;
        const call = (op: RdcOperationDefinition, args: Record<string, unknown>) =>
          executor.execute({
            type: 'toolCall',
            name: 'shell',
            id: 'call-' + ++callId,
            arguments: { rdc: { operation: op.name, args, experimentId: 'experiment-' + i } },
          });
        const shader = {
          event_id: 42 + i,
          source_text: 'float x = ' + i + '.0;',
          expected_source_hash: 'a'.repeat(64),
        };
        expect(await call(measure, {})).toMatchObject({ isError: false });
        if (i === 0) {
          const pair = await Promise.all([call(change, shader), call(change, shader)]);
          expect(pair.filter((result) => !result.isError)).toHaveLength(1);
          expect(pair.find((result) => result.isError)?.content).toEqual([
            expect.objectContaining({ text: expect.stringContaining('prior-reverted') }),
          ]);
        } else {
          expect(await call(change, shader)).toMatchObject({ isError: false });
        }
        expect(await call(revert, { replacement_id: active })).toMatchObject({ isError: false });
      }
      expect(active).toBeNull();
      expect(applied).toBe(5);
      const signed = rdcExecutionReceipts.list(sessionId);
      for (const kind of ['intervention', 'rollback', 'measurement'])
        expect(signed.filter((entry) => entry.evidence.kind === kind)).toHaveLength(5);
      expect(manual).not.toHaveBeenCalled();
      expect(reviewer).not.toHaveBeenCalled();
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({
          tool: change.name,
          approved: true,
          decidedBy: mode === 'auto-review' ? 'auto-review' : 'policy',
        }),
      );
      if (mode === 'auto-review') {
        reviewer.mockResolvedValueOnce({
          verdict: 'deny',
          reason: 'Host command requires review.',
          failedChecks: ['authorized'],
        });
        const command = await executors[0]!.execute({
          type: 'toolCall',
          id: 'host-script',
          name: 'shell',
          arguments: { command: 'git status' },
        });
        expect(command.isError).toBe(true);
        expect(reviewer).toHaveBeenCalledOnce();
        expect(reviewer.mock.calls[0]?.[0]).toMatchObject({ tool: 'shell', arguments: { command: 'git status' } });
      }
    } finally {
      turn.close();
      setRdcInteractionLock(sessionId, turnId, false);
      setRdcRuntimeContextForSession(sessionId, null);
      vi.restoreAllMocks();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
