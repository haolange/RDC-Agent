import { ownsReplayLifecycle } from '@shared/types/agentManifest';
import { AppError } from '@shared/errors/appError';
import { gpuCliInvokerService } from '../../gpu-tool/GpuCliInvokerService';
import { parseGpuNativeResult, GpuNativeFailure } from '../../gpu-tool/GpuNativeProtocol';
import { assertGpuLeaseBinding } from '../../gpu-tool/GpuOperationPolicy';
import { assertGpuContextLeaseOwnership } from '../../gpu-tool/GpuRuntimeContextRegistry';
import { registerGpuReplayFailure } from '../../gpu-tool/GpuReplayFailure';
import { GPU_DISCOVERY_PARAMETER, GpuToolInputSchema, type GpuToolInput } from '../../gpu-tool/GpuToolInput';
import { discoverGpuOperations, gpuDiscoveryView } from '../../gpu-tool/GpuOperationDiscovery';
import { executeGpuOperation } from '../../gpu-tool/executeGpuOperation';
import { createGpuProgressReporter } from '../../gpu-tool/GpuOperationProgress';
import { toolFailureOf } from '../../runtime/toolFailure';
import { observeGpuOperation } from './GpuObservation';
import type { GpuToolCapabilities } from '../../gpu-tool/GpuToolCapabilities';
import type { GpuCliInvokerSettings } from '@shared/types/settings';
import type { JsonSchema } from '../core/types';
import type { AgentTool, AgentToolResult, ToolExecutionContext } from '../agent/AgentTool';

const COMPARISON_PARAMETERS: Record<string, JsonSchema> = {
  offset: { type: 'integer', minimum: 0, description: 'capture_compare: first difference to return (default 0).' },
  limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'capture_compare: differences (default 100).' },
  max_state_events: {
    type: 'integer',
    minimum: 0,
    maximum: 100_000,
    description: 'capture_compare: events of both captures whose pipeline state is read (default 256).',
  },
};

function gpuParameters({ operations, discovery, actions }: GpuToolCapabilities): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const variants: JsonSchema[] = [];
  if (operations !== 'none') {
    properties.operation = {
      type: 'string',
      pattern: '^[a-z_]+[.][a-z0-9_]+$',
      description: 'Call directly with a known contract. Use describe for missing details such as nested keys.',
    };
    properties.args = {
      type: 'object',
      description:
        'Native business arguments; leave it out when there are none. Main injects host_supplied_identity and rejects overrides.',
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
      required: ['operation'],
      properties: { operation: {}, args: {}, ...(execution ? { experimentId: {} } : {}) },
      additionalProperties: false,
    });
  }
  if (discovery !== 'none') {
    properties.discovery = GPU_DISCOVERY_PARAMETER;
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
      description: 'capture_select and capture_compare: an input frozen in the approved plan.',
    };
  if (actions.includes('capture_compare')) Object.assign(properties, COMPARISON_PARAMETERS);
  for (const action of actions) {
    const named = action === 'capture_select' || action === 'capture_compare';
    const paging = action === 'capture_compare' ? Object.keys(COMPARISON_PARAMETERS) : [];
    variants.push({
      type: 'object',
      required: named ? ['action', 'inputId'] : ['action'],
      properties: {
        action: { const: action },
        ...(named ? { inputId: {} } : {}),
        ...Object.fromEntries(paging.map((key) => [key, {}])),
      },
      additionalProperties: false,
    });
  }
  return { type: 'object', properties, additionalProperties: false, oneOf: variants };
}

function parseGpuInput(raw: unknown, capabilities: GpuToolCapabilities): GpuToolInput {
  const parsed = GpuToolInputSchema.safeParse(raw);
  if (!parsed.success) throw new AppError('GPU_TOOL_SCHEMA', parsed.error.message);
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
  throw new AppError('GPU_EXECUTION_DENIED', 'This request is outside the GPU capabilities granted to this turn.');
}

/** Where most questions about a frame start; every one of them is a pure observation. */
export const GPU_STARTING_POINTS = [
  'event.list_passes',
  'graph.get_render_graph',
  'graph.trace_provenance',
  'texture.compute_stats',
  'pipeline.get_state',
  'shader.get_disassembly',
];

function gpuDescription({ operations, discovery, actions }: GpuToolCapabilities): string {
  const parts = ['Use one GPU Tool request per call.'];
  if (operations !== 'none')
    parts.push(
      'Call a known operation directly with operation and args. Delegate the evidence URI and hash. Use artifact_read to page large results. Usual starting points: ' +
        GPU_STARTING_POINTS.join(', ') +
        '.',
    );
  if (discovery !== 'none')
    parts.push(
      'Search only for unknown operations and describe only for missing contract details. List pages the frozen catalog.',
    );
  if (actions.includes('doctor'))
    parts.push('version, doctor and enumerate diagnose the installation. An open replay needs none of them.');
  if (operations === 'observe')
    parts.push(
      'Read-only observation restores the entry event and stages outputs privately. Images return on vision routes. Other exports are named but discarded. Search and list show observable operations. Describe reads any frozen definition without granting execution.',
    );
  if (actions.includes('capture_compare'))
    parts.push(
      'capture_compare diffs the structure of another planned capture against the current replay: left is the current input, right is inputId. It keeps the current replay and position, compares no buffer or texture contents, and is local replay only. Revert shader replacements first.',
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
  settings: GpuCliInvokerSettings,
  signal: AbortSignal | undefined,
): Promise<AgentToolResult<Record<string, unknown>>> {
  const [command, args] =
    action === 'version' ? ['version', ['--json']] : action === 'doctor' ? ['doctor', []] : ['tools', ['list']];
  const cli = await gpuCliInvokerService.executeCLI(command, args, { abortSignal: signal, settings });
  signal?.throwIfAborted();
  const payload = parseGpuNativeResult(cli);
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    details: { action, cliAction: command, exitCode: cli.exitCode, durationMs: cli.duration_ms },
  };
}

/** The owning replay's preview window state; a failure is qualified like any read of the replay. */
async function runPreviewStatus(
  context: ToolExecutionContext,
  settings: GpuCliInvokerSettings,
  signal: AbortSignal | undefined,
): Promise<AgentToolResult<Record<string, unknown>>> {
  const lease = assertGpuLeaseBinding(context);
  const args = ['preview', 'status', '--daemon-context', lease.contextId];
  let payload: ReturnType<typeof parseGpuNativeResult>;
  let durationMs: number | undefined;
  try {
    const cli = await gpuCliInvokerService.executeCLI('session', args, {
      abortSignal: signal,
      settings,
      contextId: lease.contextId,
    });
    signal?.throwIfAborted();
    durationMs = cli.duration_ms;
    payload = parseGpuNativeResult(cli);
  } catch (error) {
    registerGpuReplayFailure(lease, error, 'session', args);
    throw error;
  }
  const current = assertGpuContextLeaseOwnership({ sessionId: context.sessionId, projectId: context.projectId });
  if (current?.version !== lease.version || current.contextId !== lease.contextId)
    throw new AppError('GPU_TOOL_OWNER', 'lease changed during the call.');
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    details: { action: 'preview_status', cliAction: 'session', exitCode: 0, durationMs },
  };
}

type LifecycleInput = Extract<
  GpuToolInput,
  { action: 'capture_select' | 'capture_compare' | 'capture_restore' | 'capture_recover' }
>;

/**
 * Select or compare a frozen input, restore the signed entry or recover a quarantined replay: the owning General turn
 * only.
 */
async function runCaptureLifecycle(
  input: LifecycleInput,
  context: ToolExecutionContext,
  signal: AbortSignal | undefined,
  onUpdate: Parameters<typeof createGpuProgressReporter>[1] | undefined,
): Promise<AgentToolResult<Record<string, unknown>>> {
  if (!context.sessionId || !context.projectId || !ownsReplayLifecycle(context) || !context.captureControl) {
    throw new AppError('GPU_CAPTURE_SCOPE_DENIED', 'the owning General turn is required.');
  }
  const control = context.captureControl;
  if (input.action === 'capture_compare') {
    const { action, inputId, ...args } = input;
    const progress = onUpdate ? createGpuProgressReporter('graph.diff_captures', onUpdate) : undefined;
    try {
      const compared = await control.compare(inputId, args, { signal, onProgress: progress?.onFrame });
      return textResult({ action, ...compared });
    } finally {
      progress?.dispose();
    }
  }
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
export function createGpuTool(
  sessionId: string | null | undefined,
  projectId: string | null | undefined,
  capabilities: GpuToolCapabilities,
): AgentTool<GpuToolInput, Record<string, unknown>> {
  const readOnly = capabilities.access === 'observe';
  return {
    name: 'gpu',
    label: 'RenderDoc',
    description: gpuDescription(capabilities),
    parameters: gpuParameters(capabilities),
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
          args.action === 'capture_compare' ||
          args.action === 'capture_restore' ||
          args.action === 'capture_recover',
        recovers: (args) => args.action === 'capture_recover',
      },
      presentation: {
        pinEvidence: (args) => 'operation' in args || 'discovery' in args || args.action === 'capture_compare',
        deliversNativeFailure: true,
      },
    },
    validateArgs(args) {
      parseGpuInput(args, capabilities);
    },
    async execute(toolCallId, rawArgs, signal, onUpdate, context) {
      try {
        const input = parseGpuInput(rawArgs, capabilities);
        signal?.throwIfAborted();
        if (
          !context?.turnId ||
          context.excludeGpuLeaseTools ||
          (sessionId && context.sessionId !== sessionId) ||
          (projectId && context.projectId !== projectId)
        )
          throw new AppError('GPU_TOOL_OWNER', 'GPU requires the owning turn.');
        const binding = context.gpuBinding;
        if (!binding?.cli.enabled || !binding.cli.command.trim())
          throw new AppError('GPU_TOOL_UNCONFIGURED', 'no frozen native CLI binding.');
        if ('action' in input) {
          if (
            input.action === 'capture_select' ||
            input.action === 'capture_compare' ||
            input.action === 'capture_restore' ||
            input.action === 'capture_recover'
          )
            return await runCaptureLifecycle(input, context, signal, onUpdate);
          if (input.action === 'preview_status') return await runPreviewStatus(context, binding.cli, signal);
          return await runInstallationQuery(input.action, binding.cli, signal);
        }
        if ('discovery' in input) {
          assertGpuLeaseBinding(context);
          if (capabilities.discovery === 'none') throw new AppError('GPU_EXECUTION_DENIED', 'No catalog access.');
          return discoverGpuOperations(
            input.discovery,
            gpuDiscoveryView(binding, input.discovery, capabilities.discovery),
          );
        }
        const progress = onUpdate ? createGpuProgressReporter(input.operation, onUpdate) : undefined;
        try {
          const run = capabilities.operations === 'execute' ? executeGpuOperation : observeGpuOperation;
          return await run(input, toolCallId, signal, context, progress?.onFrame);
        } finally {
          progress?.dispose();
        }
      } catch (error) {
        if (error instanceof GpuNativeFailure && error.deliveryResult) throw error;
        return toolFailureOf(error);
      }
    },
  };
}
