import { ownsReplayLifecycle } from '@shared/types/agentManifest';
import { AppError } from '@shared/errors/appError';
import { rdcCliInvokerService } from '../../rdc/RdcCliInvokerService';
import { parseRdcNativeResult, RdcNativeFailure } from '../../rdc/RdcNativeProtocol';
import { assertRdcLeaseBinding } from '../../rdc/RdcOperationPolicy';
import { assertRdcContextLeaseOwnership } from '../../rdc/RdcRuntimeContextRegistry';
import { registerRdcReplayFailure } from '../../rdc/RdcReplayFailure';
import { RDC_DISCOVERY_PARAMETER, RdcToolInputSchema, type RdcToolInput } from '../../rdc/RdcToolInput';
import { discoverRdcOperations, rdcDiscoveryView } from '../../rdc/RdcOperationDiscovery';
import { executeRdcOperation } from '../../rdc/executeRdcOperation';
import { createRdcProgressReporter } from '../../rdc/RdcOperationProgress';
import { toolFailureOf } from '../../runtime/toolFailure';
import { observeRdcOperation } from './RdcObservation';
import type { RdcToolCapabilities } from '../../rdc/RdcToolCapabilities';
import type { RdcCliInvokerSettings } from '@shared/types/settings';
import type { JsonSchema } from '../core/types';
import type { AgentTool, AgentToolResult, ToolExecutionContext } from '../agent/AgentTool';

function rdcParameters({ operations, discovery, actions }: RdcToolCapabilities): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const variants: JsonSchema[] = [];
  if (operations !== 'none') {
    properties.operation = {
      type: 'string',
      pattern: '^rd[.][a-z_]+[.][a-z0-9_]+$',
      description: 'Call directly with a known contract. Use describe for missing details such as nested keys.',
    };
    properties.args = {
      type: 'object',
      description: 'Native business arguments. Main injects host_supplied_identity and rejects overrides.',
    };
    const execution = operations === 'execute';
    if (execution)
      properties.experimentId = {
        type: 'string',
        minLength: 1,
        maxLength: 128,
        pattern: '\\S',
        description: 'Bind a signed measurement, intervention or rollback receipt to this experiment.',
      };
    variants.push({
      type: 'object',
      required: ['operation', 'args'],
      properties: { operation: {}, args: {}, ...(execution ? { experimentId: {} } : {}) },
      additionalProperties: false,
    });
  }
  if (discovery !== 'none') {
    properties.discovery = RDC_DISCOVERY_PARAMETER;
    variants.push({
      type: 'object',
      required: ['discovery'],
      properties: { discovery: {} },
      additionalProperties: false,
    });
  }
  if (actions.length) properties.action = { type: 'string', enum: [...actions] };
  if (actions.includes('capture_select'))
    properties.inputId = {
      type: 'string',
      minLength: 1,
      maxLength: 256,
      description: 'Only capture_select, using an input frozen in the approved plan.',
    };
  for (const action of actions) {
    const select = action === 'capture_select';
    variants.push({
      type: 'object',
      required: select ? ['action', 'inputId'] : ['action'],
      properties: { action: { const: action }, ...(select ? { inputId: {} } : {}) },
      additionalProperties: false,
    });
  }
  return { type: 'object', properties, additionalProperties: false, oneOf: variants };
}

function parseRdcInput(raw: unknown, capabilities: RdcToolCapabilities): RdcToolInput {
  const parsed = RdcToolInputSchema.safeParse(raw);
  if (!parsed.success) throw new AppError('RDC_TOOL_SCHEMA', parsed.error.message);
  const input = parsed.data;
  if ('action' in input) {
    if (capabilities.actions.includes(input.action)) return input;
  } else if ('discovery' in input) {
    if (capabilities.discovery !== 'none') return input;
  } else if (
    capabilities.operations === 'execute' ||
    (capabilities.operations === 'observe' && !('experimentId' in input))
  ) {
    return input;
  }
  throw new AppError('RDC_EXECUTION_DENIED', 'This request is outside the RDC capabilities granted to this turn.');
}

function rdcDescription({ operations, discovery, actions }: RdcToolCapabilities): string {
  const parts = ['Use one RenderDoc request per call.'];
  if (operations !== 'none')
    parts.push(
      'Call a known operation directly with operation and args. Delegate the evidence URI and hash. Use artifact_read to page large results.',
    );
  if (discovery !== 'none')
    parts.push(
      'Search only for unknown operations and describe only for missing contract details. List pages the frozen catalog.',
    );
  if (operations === 'observe')
    parts.push(
      'Read-only observation restores the entry event and stages outputs privately. Images return on vision routes. Other exports are named but discarded. Search and list show observable operations. Describe reads any frozen definition without granting execution.',
    );
  if (actions.includes('capture_restore'))
    parts.push(
      'capture_restore compares the current position with the signed entry even when changed is false. When restored is true, proceed with delivery. The host verifies and signs the terminal receipt as the turn ends.',
    );
  if (actions.includes('capture_recover'))
    parts.push(
      'Join relevant child executions before recovering a quarantined replay. After recovery, start interrupted experiments with a new baseline.',
    );
  return parts.join(' ');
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
    throw new AppError('RDC_TOOL_OWNER', 'lease changed during the call.');
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    details: { action: 'preview_status', cliAction: 'session', exitCode: 0, durationMs },
  };
}

type LifecycleInput = Extract<RdcToolInput, { action: 'capture_select' | 'capture_restore' | 'capture_recover' }>;

/** Select a frozen input, restore the signed entry or recover a quarantined replay: the owning General turn only. */
async function runCaptureLifecycle(
  input: LifecycleInput,
  context: ToolExecutionContext,
  signal: AbortSignal | undefined,
): Promise<AgentToolResult<Record<string, unknown>>> {
  if (!context.sessionId || !context.projectId || !ownsReplayLifecycle(context) || !context.captureControl) {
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

/** The model selects a request. Only the assembled instance decides how a native operation runs. */
export function createRdcTool(
  sessionId: string | null | undefined,
  projectId: string | null | undefined,
  capabilities: RdcToolCapabilities,
): AgentTool<RdcToolInput, Record<string, unknown>> {
  const readOnly = capabilities.access === 'observe';
  return {
    name: 'rdc',
    label: 'RenderDoc',
    description: rdcDescription(capabilities),
    parameters: rdcParameters(capabilities),
    permissionHint: readOnly ? 'readonly' : 'mutation',
    spec: {
      access: capabilities.access,
      isReadOnly: readOnly,
      concurrency: 'exclusive',
      isDestructive: !readOnly,
      sideEffect: 'session',
      category: 'system',
      requiresApproval: !readOnly,
      capture: {
        discovery: capabilities.discovery,
        live: (args) =>
          'operation' in args ||
          args.action === 'preview_status' ||
          args.action === 'capture_select' ||
          args.action === 'capture_restore' ||
          args.action === 'capture_recover',
        recovers: (args) => args.action === 'capture_recover',
      },
      presentation: { pinEvidence: (args) => 'operation' in args || 'discovery' in args, deliversNativeFailure: true },
    },
    validateArgs(args) {
      parseRdcInput(args, capabilities);
    },
    async execute(toolCallId, rawArgs, signal, onUpdate, context) {
      try {
        const input = parseRdcInput(rawArgs, capabilities);
        signal?.throwIfAborted();
        if (
          !context?.turnId ||
          context.excludeRdcLeaseTools ||
          (sessionId && context.sessionId !== sessionId) ||
          (projectId && context.projectId !== projectId)
        )
          throw new AppError('RDC_TOOL_OWNER', 'RDC requires the owning turn.');
        const binding = context.rdcBinding;
        if (!binding?.cli.enabled || !binding.cli.command.trim())
          throw new AppError('RDC_TOOL_UNCONFIGURED', 'no frozen native CLI binding.');
        if ('action' in input) {
          if (
            input.action === 'capture_select' ||
            input.action === 'capture_restore' ||
            input.action === 'capture_recover'
          )
            return await runCaptureLifecycle(input, context, signal);
          if (input.action === 'preview_status') return await runPreviewStatus(context, binding.cli, signal);
          return await runInstallationQuery(input.action, binding.cli, signal);
        }
        if ('discovery' in input) {
          assertRdcLeaseBinding(context);
          if (capabilities.discovery === 'none') throw new AppError('RDC_EXECUTION_DENIED', 'No catalog access.');
          return discoverRdcOperations(
            input.discovery,
            rdcDiscoveryView(binding, input.discovery, capabilities.discovery),
          );
        }
        const progress = onUpdate ? createRdcProgressReporter(input.operation, onUpdate) : undefined;
        try {
          const run = capabilities.operations === 'execute' ? executeRdcOperation : observeRdcOperation;
          return await run(input, toolCallId, signal, context, progress?.onFrame);
        } finally {
          progress?.dispose();
        }
      } catch (error) {
        if (error instanceof RdcNativeFailure && error.deliveryResult) throw error;
        return toolFailureOf(error);
      }
    },
  };
}
