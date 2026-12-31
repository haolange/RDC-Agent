import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { DEFAULT_GPU_CLI_INVOKER } from '@shared/constants/appSettingsDefaults';
import { AgentSlotRegistry } from '../agent-runtime/orchestration/AgentSlotRegistry';
import { DeferredToolActivationTracker } from '../agent-runtime/orchestration/DeferredToolActivationTracker';
import { RuntimeToolAssembly } from '../agent-runtime/orchestration/RuntimeToolAssembly';
import { ToolExecutorFactory } from '../agent-runtime/orchestration/ToolExecutorFactory';
import { TurnHandle } from '../agent-runtime/orchestration/TurnCoordinator';
import { createTurnPermissionReview } from '../agent-runtime/orchestration/TurnPermissionReview';
import { registerGpuPermissionGuards } from '../agent-runtime/permissions/AgentPermissionPolicy';
import { registerAdmissionAdapter } from '../agent-runtime/permissions/PermissionAdmission';
import { authorizeToolPermission } from '../agent-runtime/permissions/ToolPermissionAuthorization';
import { agentToolApprovalRequestService } from '../agent-runtime/permissions/AgentToolApprovalRequestService';
import { createGpuTool } from '../agent-runtime/orchestration/GpuTool';
import { shellTool } from '../agent-runtime/tools/primitives/ShellTool';
import { appPathService } from '../runtime/AppPathService';
import { auditLog } from '../runtime/AuditLog';
import { runtimePermissionStateService } from '../runtime/RuntimePermissionStateService';
import { sessionRecordStore } from '../sessions/store/sessionStores';
import { secretStorageService } from '../settings/settings-core/SecretStorageService';
import { CAPTURE_SHA256_FIXTURE, eventMetricResult } from '../testing/gpuMetricFixtures';
import { gpuCliInvokerService } from './GpuCliInvokerService';
import { gpuExecutionReceipts } from './GpuExecutionReceipts';
import { setGpuInteractionLock } from './GpuOperationCoordinator';
import { setGpuRuntimeContextForSession } from './GpuRuntimeContextRegistry';
import { bindGpuTurn, freezeGpuTurnBinding } from './GpuTurnBindings';
import { createGpuAdmissionAdapter } from './gpuAdmission';
import { evaluateGpuToolPreflight } from './gpuToolPreflight';
import { gpuCommandGuard } from './gpuCommandGuard';
import type { GpuOperationDefinition } from './GpuOperationCatalog';
import type { EffectiveRuntimePlan } from '../agent-runtime/EffectiveRuntimePlan';
import type { AgentTurnRun } from '../agent-runtime/orchestration/AgentTurnRunner';
import type { PermissionReviewer } from '../agent-runtime/permissions/PermissionReviewRuntime';
import type { AgentTool } from '../agent-runtime/agent/AgentTool';
import type { AgentApprovalEventPayload } from '@shared/types/agentRuntime';

registerGpuPermissionGuards({ preflight: evaluateGpuToolPreflight, checkCommand: gpuCommandGuard });
registerAdmissionAdapter(createGpuAdmissionAdapter());

it('cannot reuse a consumed approval for an identical request on a different gpu instance', async () => {
  const sessionId = 'same-session';
  const turnId = 'same-turn';
  const toolCallId = 'same-call';
  const pending: string[] = [];
  const audit = vi.spyOn(auditLog, 'record').mockImplementation(() => {});
  const request = (tool: AgentTool) =>
    authorizeToolPermission(
      {
        decision: {
          tool,
          toolCall: { name: 'gpu', id: toolCallId, arguments: { action: 'version' } },
          accessCeiling: 'full',
          permissionConstraints: {
            readableRoots: [],
            writableRoots: [],
            allowedCommandPrefixes: [],
            deniedCommandPrefixes: [],
          },
        },
        approval: {
          agentId: 'general',
          sessionId,
          turnId,
          toolCallId,
          toolName: 'gpu',
          context: { sessionId, turnId },
          onEvent(event) {
            if (event.type === 'approval.requested') pending.push(event.payload.approvalId);
          },
        },
        assertLive: () => {},
      },
      { mode: 'default', revision: 1 },
      new AbortController().signal,
    );
  const answer = (approvalId: string, approved: boolean) =>
    agentToolApprovalRequestService.answer({
      sessionId,
      turnId,
      approvalId,
      approved,
    });
  try {
    const first = request(
      createGpuTool(sessionId, 'project', {
        access: 'mutate',
        operations: 'none',
        discovery: 'full',
        actions: ['version', 'capture_restore'],
      }),
    );
    answer(pending[0]!, true);
    await expect(first).resolves.toMatchObject({ action: 'ask_user', operation: 'version' });
    const second = request(
      createGpuTool(sessionId, 'project', {
        access: 'execute',
        operations: 'execute',
        discovery: 'full',
        actions: ['version'],
      }),
    );
    expect(pending).toHaveLength(2);
    expect(() => answer(pending[0]!, true)).toThrow('TOOL_APPROVAL_REQUEST_NOT_FOUND');
    expect(agentToolApprovalRequestService.isPending(sessionId, turnId, pending[1]!)).toBe(true);
    answer(pending[1]!, false);
    await expect(second).rejects.toMatchObject({ code: 'USER_DENIED' });
    expect(audit).toHaveBeenLastCalledWith(
      expect.objectContaining({ tool: 'gpu', operation: 'version', approved: false }),
    );
  } finally {
    agentToolApprovalRequestService.cancelTurn(turnId);
    audit.mockRestore();
  }
});

function definition(operation: string, evidence_kind: GpuOperationDefinition['evidence_kind'], properties = {}) {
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
    backends: ['renderdoc'],
    execution_budget: {
      rule: 'no_progress',
      default_no_progress_ms: 60_000,
      min_no_progress_ms: 30_000,
      max_no_progress_ms: 3_600_000,
    },
  } satisfies GpuOperationDefinition;
}

const measure = definition('metric.get_event_durations', 'measurement');
const change = definition('fixture.change', 'intervention', {
  event_id: { type: 'integer' },
  source_text: { type: 'string' },
  expected_source_hash: { type: 'string' },
});
const revert = definition('fixture.revert', 'rollback', { replacement_id: { type: 'string' } });

it.each(['auto-review', 'default'] as const)(
  'runs five restored interventions through the General tool executor in %s',
  async (mode) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'gpu-tool-permission-'));
    const sessionId = 'tool-permission-' + mode;
    const projectId = 'project',
      turnId = 'turn';
    const turn = new TurnHandle({ sessionKey: sessionId, turnId, generation: 1 });
    const lease = setGpuRuntimeContextForSession(
      sessionId,
      {
        contextId: sessionId,
        backend: 'local',
        runtimeOwner: sessionId,
        ownerLeaseId: 'lease',
        replaySessionId: 'replay',
        captureFileId: 'capture',
        captureSha256: CAPTURE_SHA256_FIXTURE,
        updatedAt: Date.now(),
      },
      { projectId },
    );
    setGpuInteractionLock(sessionId, turnId, true);
    const plan = {
      accessCeiling: 'full',
      toolAllowlist: ['gpu', 'shell'],
      routeCapability: { visionInputMode: 'disabled' },
      permissionConstraints: {
        readableRoots: [],
        writableRoots: [],
        allowedCommandPrefixes: [],
        deniedCommandPrefixes: [],
      },
    } as unknown as EffectiveRuntimePlan;
    bindGpuTurn(
      plan,
      freezeGpuTurnBinding(
        { ...DEFAULT_GPU_CLI_INVOKER, enabled: true, command: 'fixture', noProgressTimeoutMs: 60_000 },
        [measure, change, revert],
        lease,
      ),
    );
    runtimePermissionStateService.initialize(mode);
    runtimePermissionStateService.commitMode(mode);
    try {
      vi.spyOn(appPathService, 'getUserResourceRoot').mockReturnValue(directory);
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
      const approvals = new Set<string>();
      const gpuTool = createGpuTool(sessionId, projectId, {
        access: 'execute',
        operations: 'execute',
        discovery: 'full',
        actions: [],
      });
      const reviewer = vi.fn<PermissionReviewer>();
      let applied = 0,
        active: string | null = null;
      vi.spyOn(gpuCliInvokerService, 'executeCLI').mockImplementation(async (_command, args) => {
        const operation = args![0],
          input = JSON.parse(args![2]!) as Record<string, unknown>;
        let data: Record<string, unknown>;
        if (operation === measure.name) {
          data = eventMetricResult({ durations: [[42, active ? 3 : 1]], replacementIds: active ? [active] : [] });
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
          resolveRuntimeTools: () => ({
            toolMap: new Map<string, AgentTool>([
              ['shell', shellTool],
              ['gpu', gpuTool],
            ]),
            definitions: [],
          }),
        },
      });
      const createExecutor = () => {
        const review = createTurnPermissionReview({
          input: { projectId, agentId: 'general' },
          executionScopeId: sessionId,
          turnHandle: turn,
          preparedRuntime: { effectivePlan: plan, approvedExecution: null },
        } as unknown as AgentTurnRun);
        return factory.createToolExecutor('general', ['gpu', 'shell'], sessionId, {
          ...review,
          reviewPermission: reviewer,
          effectivePlan: plan,
          sessionId,
          turnId,
          projectId,
          projectRootPath: directory,
          eventContext: { sessionId, turnId },
          onEvent(event) {
            if (event.type !== 'approval.requested') return;
            const card = event.payload as AgentApprovalEventPayload;
            if (card.reviewer === 'auto_review') return;
            expect(card.toolName).toBe('gpu');
            expect(approvals.has(card.approvalId)).toBe(false);
            approvals.add(card.approvalId);
            agentToolApprovalRequestService.answer({ sessionId, turnId, approvalId: card.approvalId, approved: true });
          },
        });
      };
      const executor = createExecutor();
      let callId = 0;
      for (let i = 0; i < 5; ++i) {
        const call = (op: GpuOperationDefinition, args: Record<string, unknown>) =>
          executor.execute({
            type: 'toolCall',
            name: 'gpu',
            id: 'call-' + ++callId,
            arguments: { operation: op.name, args, experimentId: 'experiment-' + i },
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
      const signed = gpuExecutionReceipts.list(sessionId);
      for (const kind of ['intervention', 'rollback', 'measurement'])
        expect(signed.filter((entry) => entry.evidence.kind === kind)).toHaveLength(5);
      expect(approvals.size).toBe(mode === 'default' ? callId : 0);
      expect(reviewer).not.toHaveBeenCalled();
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({
          tool: 'gpu',
          operation: change.name,
          approved: true,
          decidedBy: mode === 'auto-review' ? 'auto-review' : 'user',
        }),
      );
      if (mode === 'auto-review') {
        reviewer.mockResolvedValueOnce({
          verdict: 'deny',
          reason: 'Host command requires review.',
          failedChecks: ['authorized'],
        });
        const command = await executor.execute({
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
      setGpuInteractionLock(sessionId, turnId, false);
      setGpuRuntimeContextForSession(sessionId, null);
      vi.restoreAllMocks();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
