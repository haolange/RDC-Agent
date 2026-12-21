import { z } from 'zod';
import { RDC_PROBE_ACTIONS } from '@shared/constants/rdcProbe';
import { ownsReplayLifecycle } from '@shared/types/agentManifest';
import { RDC_DISCOVERY_OPERATIONS } from '@shared/constants/rdcDiscoveryOperations';
import { AppError, errorCodeOf } from '@shared/errors/appError';
import { rdcCliInvokerService } from '../../rdc/RdcCliInvokerService';
import { parseRdcNativeResult, RdcNativeFailure } from '../../rdc/RdcNativeProtocol';
import { assertRdcLeaseBinding } from '../../rdc/RdcOperationPolicy';
import { assertRdcContextLeaseOwnership } from '../../rdc/RdcRuntimeContextRegistry';
import { registerRdcReplayFailure } from '../../rdc/RdcReplayFailure';
import { RDC_DISCOVERY_PARAMETER, RdcDiscoverySchema } from '../../rdc/RdcShellInput';
import { observeRdcOperation } from './RdcObservation';
import type { RdcCliInvokerSettings } from '@shared/types/settings';
import type { JsonSchema } from '../core/types';
import type { AgentTool, AgentToolResult, AgentToolSpec, ToolExecutionContext } from '../agent/AgentTool';

const bareAction = <T extends string>(action: T) => z.object({ action: z.literal(action) }).strict();

const observationInputs = [
  z
    .object({
      action: z.literal('probe'),
      rdc: z.union([
        z
          .object({
            operation: z.string().regex(/^rd[.][a-z_]+[.][a-z0-9_]+$/),
            args: z.record(z.string(), z.unknown()),
          })
          .strict(),
        z.object({ discovery: RdcDiscoverySchema }).strict(),
      ]),
    })
    .strict(),
  bareAction('enumerate'),
  bareAction('doctor'),
  bareAction('version'),
  bareAction('preview_status'),
] as const;
const lifecycleInputs = [
  z.object({ action: z.literal('capture_select'), inputId: z.string().min(1).max(256) }).strict(),
  bareAction('capture_restore'),
  bareAction('capture_recover'),
] as const;
export const RdcProbeInputSchema = z.discriminatedUnion('action', [...observationInputs, ...lifecycleInputs]);
export type RdcProbeInput = z.infer<typeof RdcProbeInputSchema>;
const RdcObservationInputSchema: z.ZodType<RdcProbeInput> = z.discriminatedUnion('action', [...observationInputs]);
const LIFECYCLE_ACTIONS: ReadonlySet<string> = new Set(['capture_select', 'capture_restore', 'capture_recover']);

const observationParameter: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  oneOf: [
    {
      type: 'object',
      required: ['operation', 'args'],
      properties: { operation: {}, args: {} },
      additionalProperties: false,
    },
    { type: 'object', required: ['discovery'], properties: { discovery: {} }, additionalProperties: false },
  ],
  properties: {
    discovery: RDC_DISCOVERY_PARAMETER,
    operation: {
      type: 'string',
      description:
        'A read-only catalog operation: effects at most replay_position, replay_position_temporary and artifact_write. Discovery search and list show only these; describe works for any frozen operation.',
    },
    args: {
      type: 'object',
      description:
        'Native business arguments, as for shell.rdc. Main injects the replay identity and chooses every output path; an output path you give is ignored.',
    },
  },
};

const bareVariant = (action: string): JsonSchema => ({
  type: 'object',
  required: ['action'],
  additionalProperties: false,
  properties: { action: { const: action } },
});

const observationVariants: JsonSchema[] = [
  {
    type: 'object',
    required: ['action', 'rdc'],
    additionalProperties: false,
    properties: { action: { const: 'probe' }, rdc: observationParameter },
  },
  ...['enumerate', 'doctor', 'version', 'preview_status'].map(bareVariant),
];

const lifecycleVariants: JsonSchema[] = [
  {
    type: 'object',
    required: ['action', 'inputId'],
    additionalProperties: false,
    properties: { action: { const: 'capture_select' }, inputId: { type: 'string', minLength: 1, maxLength: 256 } },
  },
  ...['capture_restore', 'capture_recover'].map(bareVariant),
];

/** A turn that does not own the replay lifecycle is offered only the observing actions. */
function probeParameters(replayLifecycle: boolean): JsonSchema {
  return {
    type: 'object',
    required: ['action'],
    additionalProperties: false,
    oneOf: replayLifecycle ? [...observationVariants, ...lifecycleVariants] : observationVariants,
    properties: {
      action: {
        type: 'string',
        enum: RDC_PROBE_ACTIONS.filter((action) => replayLifecycle || !LIFECYCLE_ACTIONS.has(action)),
      },
      ...(replayLifecycle
        ? {
            inputId: {
              type: 'string',
              minLength: 1,
              maxLength: 256,
              description: 'Only capture_select, using an input frozen in the approved plan.',
            },
          }
        : {}),
      rdc: observationParameter,
    },
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Installation queries that never reach a capture. */
const OFFLINE_PROBE_ACTIONS = new Set(['enumerate', 'doctor', 'version']);

/** A catalog query answers from the frozen catalog; every other action but the installation queries reaches the replay. */
function reachesLiveCapture(args: Record<string, unknown>): boolean {
  if (OFFLINE_PROBE_ACTIONS.has(String(args.action))) return false;
  return !(args.action === 'probe' && isRecord(args.rdc) && 'discovery' in args.rdc);
}

/** The catalog operation an observation names, so per-operation policy applies to it as it does to shell.rdc. */
function observedOperation(args: Record<string, unknown>): string | undefined {
  if (args.action !== 'probe' || !isRecord(args.rdc)) return undefined;
  if (typeof args.rdc.operation === 'string') return args.rdc.operation;
  const kind = isRecord(args.rdc.discovery) ? args.rdc.discovery.kind : undefined;
  return kind === 'search' || kind === 'describe' || kind === 'list' ? RDC_DISCOVERY_OPERATIONS[kind] : undefined;
}

export const RDC_PROBE_TOOL_SPEC: AgentToolSpec = {
  isReadOnly: true,
  concurrency: 'exclusive',
  isDestructive: false,
  sideEffect: 'session',
  category: 'system',
  requiresApproval: false,
  capture: {
    live: reachesLiveCapture,
    recovers: (args) => args.action === 'capture_recover',
    replayLifecycle: (args) =>
      args.action === 'capture_select' || args.action === 'capture_restore' || args.action === 'capture_recover'
        ? args.action
        : null,
    observedOperation,
  },
  // A successful observation keeps its URI/hash so it can be delegated as evidence.
  presentation: { pinEvidence: (args) => args.action === 'probe', deliversNativeFailure: true },
};

function fail(error: unknown): AgentToolResult<Record<string, unknown>> {
  const message = error instanceof Error ? error.message : String(error);
  const code = errorCodeOf(error);
  return { content: [{ type: 'text', text: message }], isError: true, ...(code ? { details: { code } } : {}) };
}

function textResult(payload: Record<string, unknown>): AgentToolResult<Record<string, unknown>> {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], details: payload };
}

/** Installation queries: the frozen CLI's version, its doctor report or its tool list. */
async function runInstallationQuery(
  action: 'version' | 'doctor' | 'enumerate',
  settings: RdcCliInvokerSettings,
  signal: AbortSignal | undefined,
): Promise<AgentToolResult<Record<string, unknown>>> {
  const [command, args] =
    action === 'version' ? ['version', ['--json']] : action === 'doctor' ? ['doctor', []] : ['tools', ['list']];
  const cli = await rdcCliInvokerService.executeCLI(command, args, { abortSignal: signal, settings });
  signal?.throwIfAborted();
  const payload = parseRdcNativeResult(cli);
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    details: { action, cliAction: command, exitCode: cli.exitCode, durationMs: cli.duration_ms },
  };
}

/** The owning replay's preview window state; a failure is qualified like any read of the replay. */
async function runPreviewStatus(
  context: ToolExecutionContext,
  settings: RdcCliInvokerSettings,
  signal: AbortSignal | undefined,
): Promise<AgentToolResult<Record<string, unknown>>> {
  const lease = assertRdcLeaseBinding(context);
  const args = ['preview', 'status', '--daemon-context', lease.contextId];
  let payload: ReturnType<typeof parseRdcNativeResult>;
  let durationMs: number | undefined;
  try {
    const cli = await rdcCliInvokerService.executeCLI('session', args, {
      abortSignal: signal,
      settings,
      contextId: lease.contextId,
    });
    signal?.throwIfAborted();
    durationMs = cli.duration_ms;
    payload = parseRdcNativeResult(cli);
  } catch (error) {
    registerRdcReplayFailure(lease, error, 'session', args);
    throw error;
  }
  const current = assertRdcContextLeaseOwnership({ sessionId: context.sessionId, projectId: context.projectId });
  if (current?.version !== lease.version || current.contextId !== lease.contextId)
    throw new AppError('RDC_PROBE_OWNER', 'lease changed during the call.');
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    details: { action: 'preview_status', cliAction: 'session', exitCode: 0, durationMs },
  };
}

type LifecycleInput = Extract<RdcProbeInput, { action: 'capture_select' | 'capture_restore' | 'capture_recover' }>;

/** Select a frozen input, restore the signed entry or recover a quarantined replay: the owning General turn only. */
async function runCaptureLifecycle(
  input: LifecycleInput,
  owner: { sessionId: string | null; projectId: string | null },
  context: ToolExecutionContext | undefined,
  signal: AbortSignal | undefined,
): Promise<AgentToolResult<Record<string, unknown>>> {
  if (
    !owner.sessionId ||
    !owner.projectId ||
    context?.sessionId !== owner.sessionId ||
    context.projectId !== owner.projectId ||
    !ownsReplayLifecycle(context) ||
    !context.turnId ||
    !context.captureControl
  ) {
    throw new AppError('RDC_CAPTURE_SCOPE_DENIED', 'the owning General turn is required.');
  }
  const control = context.captureControl;
  const changed =
    input.action === 'capture_select'
      ? await control.select(input.inputId, signal)
      : input.action === 'capture_recover'
        ? await control.recover(signal)
        : { ...(await control.restore(signal)), current: undefined };
  const restoration = input.action === 'capture_restore' ? await control.restorationStatus(signal) : undefined;
  signal?.throwIfAborted();
  const current = changed.current
    ? {
        inputId: changed.current.inputId,
        contentSha256: changed.current.contentSha256,
        deviceId: changed.current.deviceId,
        eventId: changed.current.native.eventId,
        target: changed.current.target,
      }
    : null;
  return textResult({
    action: input.action,
    changed: changed.changed,
    ...(changed.receipt ? { receipt: changed.receipt } : {}),
    ...(input.action === 'capture_restore' ? {} : { current }),
    ...(restoration
      ? {
          restoration: {
            restored: restoration.restored,
            original: restoration.original,
            current: restoration.current,
            baselineReceipt: restoration.receipt,
            terminalReceiptPending: true,
          },
        }
      : {}),
  });
}

const PROBE_OBSERVATION =
  'Observe the bound replay without changing it. probe runs one read-only catalog operation with the same rdc input as shell.rdc, or a discovery query over the operations it may run. Main returns the replay to its entry event, chooses every output path, returns exported images as image blocks on vision routes and names other outputs without returning them. Delegate the returned evidence URI and hash; use artifact_read to page large results. ';
const PROBE_LIFECYCLE =
  'The owning General can restore its signed entry: capture_restore compares the current position with that entry, including when changed is false; when restored is true, proceed with delivery, and the host checks again and signs the terminal receipt as the turn ends. Selecting another capture uses an inputId from the frozen plan. To recover a quarantined replay, join relevant child executions first; the host verifies ownership and the recorded process exit and limits recovery attempts per input and turn. An interrupted experiment keeps its receipts with the old process; measure a new baseline after recovery. ';
const PROBE_EXAMPLES =
  'Find draws: {"action":"probe","rdc":{"operation":"rd.event.search_actions","args":{"query":{"flags_include":["Drawcall"]}}}}. Export a texture: {"action":"probe","rdc":{"operation":"rd.export.texture","args":{"texture_id":"..."}}}.';

/** replayLifecycle: whether this turn owns the replay (ownsReplayLifecycle); a turn that does not is offered only observation. */
export function createRdcProbeTool(
  sessionId: string | null | undefined,
  projectId: string | null | undefined,
  replayLifecycle: boolean,
): AgentTool<RdcProbeInput, Record<string, unknown>> {
  const inputSchema = replayLifecycle ? RdcProbeInputSchema : RdcObservationInputSchema;
  return {
    name: 'rdc_probe',
    label: 'RDC Probe',
    description: PROBE_OBSERVATION + (replayLifecycle ? PROBE_LIFECYCLE : '') + PROBE_EXAMPLES,
    parameters: probeParameters(replayLifecycle),
    permissionHint: 'readonly',
    spec: RDC_PROBE_TOOL_SPEC,
    async execute(toolCallId, rawArgs, signal, _onUpdate, context) {
      try {
        const parsed = inputSchema.safeParse(rawArgs);
        if (!parsed.success)
          throw new AppError(
            'RDC_PROBE_SCHEMA',
            parsed.error.issues.map((issue) => issue.message).join('; ') +
              ' Example: {"action":"probe","rdc":{"discovery":{"kind":"search","query":"pixel history"}}}.',
          );
        const input = parsed.data;
        signal?.throwIfAborted();
        if (context?.excludeRdcLeaseTools) throw new AppError('RDC_PROBE_OWNER', 'offline child cannot access RDC.');
        const settings = context?.rdcBinding?.cli;
        if (!settings?.enabled || !settings.command.trim())
          throw new AppError('RDC_PROBE_UNCONFIGURED', 'no frozen native CLI binding.');
        if (
          input.action === 'capture_select' ||
          input.action === 'capture_restore' ||
          input.action === 'capture_recover'
        )
          return await runCaptureLifecycle(
            input,
            { sessionId: sessionId ?? context?.sessionId ?? null, projectId: projectId ?? context?.projectId ?? null },
            context,
            signal,
          );
        if (input.action === 'probe') return await observeRdcOperation(input.rdc, toolCallId, signal, context);
        if (input.action === 'preview_status') return await runPreviewStatus(context!, settings, signal);
        return await runInstallationQuery(input.action, settings, signal);
      } catch (error) {
        // A qualified native failure reaches the model as the evidence main verified, not as bare text.
        if (error instanceof RdcNativeFailure && error.deliveryResult) throw error;
        return fail(error);
      }
    },
  };
}
