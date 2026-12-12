import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { allowsNativeRdcExecution } from '@shared/constants/toolAccess';
import { AppError } from '@shared/errors/appError';
import { unknownRdcOperationError } from '../../rdc/rdcOperationNames';
import { assertRdcLeaseBinding, authorizeRdcOperation } from '../../rdc/RdcOperationPolicy';
import { discoverRdcOperations, rdcCatalogView, type RdcCatalogView } from '../../rdc/RdcOperationDiscovery';
import { rdcExecutionIdentity, runRdcCall, type RdcCall, type RdcCallScope } from '../../rdc/RdcOperationCall';
import { RdcOutputFiles } from '../../rdc/rdcOutputFiles';
import { isReadOnlyRdcObservation } from '../../rdc/rdcQuarantineDecision';
import { rdcInvocationRecord } from '../../rdc/RdcInvocationRecord';
import { rdcExecutionReceipts, replayStateAt } from '../../rdc/RdcExecutionReceipts';
import { replayIncarnation, type RdcTurnBinding } from '../../rdc/RdcTurnBindings';
import { isWithinRoot, withTemporaryPathAccess } from '../../runtime/toolFiles';
import { assertSafeImageAttachment } from '../attachments/ConversationAttachmentMaterializer';
import { recordToolImagePreview } from '../attachments/ToolImagePreviewStore';
import type { RdcOperationDefinition } from '../../rdc/RdcOperationCatalog';
import type { RdcNativeEnvelope } from '../../rdc/RdcNativeProtocol';
import type { RdcDiscoveryRequest } from '../../rdc/RdcShellInput';
import type { AgentToolResult, ToolExecutionContext } from '../agent/AgentTool';

/** A read-only observation: one catalog operation, or a query over the operations an observation may call. */
export type RdcObservationRequest =
  { operation: string; args: Record<string, unknown> } | { discovery: RdcDiscoveryRequest };

type ImageBlock = { type: 'image'; data: string; mimeType: string };

/** File extensions native writers infer their format from when the call names none. */
const DEFAULT_OUTPUT_EXTENSIONS: Readonly<Record<string, string>> = {
  'rd.export.texture': 'png',
  'rd.export.screenshot': 'png',
  'rd.texture.render_overlay': 'png',
  'rd.util.diff_images': 'png',
  'rd.capture.get_thumbnail': 'png',
  'rd.texture.get_data': 'npz',
  'rd.export.mesh': 'obj',
};
const FORMAT_ARGUMENTS = ['file_format', 'image_format', 'format'];
const IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const NOT_RETURNED =
  '[not returned by a read-only observation; export it during execution through an Executor with full access]';
const NO_VISION = '[image not returned: the selected model route does not accept images]';

/** An operation outside the view changes the replay or its runtime, which a read-only observation never does. */
function assertObservable(
  operation: string,
  binding: RdcTurnBinding,
  view: RdcCatalogView,
  context: ToolExecutionContext,
): RdcOperationDefinition {
  const definition = view.definitions.find((item) => item.name === operation);
  if (definition) return definition;
  if (binding.definitions.some((item) => item.name === operation))
    throw new AppError(
      'RDC_EXECUTION_DENIED',
      `${operation} changes the replay or its runtime, so rdc_probe cannot run it; ` +
        (allowsNativeRdcExecution(context)
          ? 'use shell with the same rdc arguments.'
          : 'an Executor with full access runs it during execution.'),
    );
  throw unknownRdcOperationError(
    operation,
    view.definitions.map((item) => item.name),
  );
}

function outputExtension(definition: RdcOperationDefinition, args: Record<string, unknown>): string {
  const format = FORMAT_ARGUMENTS.map((key) => args[key]).find(
    (value): value is string => typeof value === 'string' && /^[a-z0-9]{1,8}$/iu.test(value),
  );
  return (format ?? DEFAULT_OUTPUT_EXTENSIONS[definition.name] ?? 'bin').toLowerCase();
}

/** The host chooses every output of an observation inside its private staging directory; a path the caller gave is ignored. */
function withStagedOutputs(
  definition: RdcOperationDefinition,
  args: Record<string, unknown>,
  staging: string,
): { args: Record<string, unknown>; notes: string[] } {
  const staged = { ...args };
  const notes: string[] = [];
  for (const entry of definition.path_inputs) {
    if (entry.access !== 'write') continue;
    const given = args[entry.name];
    const requestedExtension = typeof given === 'string' ? path.extname(given).slice(1) : '';
    const extension = FORMAT_ARGUMENTS.some((key) => typeof args[key] === 'string')
      ? outputExtension(definition, args)
      : /^[a-z0-9]{1,8}$/iu.test(requestedExtension)
        ? requestedExtension.toLowerCase()
        : outputExtension(definition, args);
    staged[entry.name] = entry.name.endsWith('_dir')
      ? path.join(staging, entry.name)
      : path.join(staging, `${entry.name}.${extension}`);
    if (given !== undefined)
      notes.push(
        `${entry.name} ${JSON.stringify(given)} was ignored: a read-only observation writes to a file the host chooses and removes afterwards. Exported images are returned as image blocks on vision routes; other outputs are named but not returned.`,
      );
  }
  return { args: staged, notes };
}

function stagedPaths(value: unknown, staging: string, found: Set<string>): void {
  if (typeof value === 'string' && path.isAbsolute(value) && isWithinRoot(value, staging)) found.add(value);
  else if (Array.isArray(value)) for (const item of value) stagedPaths(item, staging, found);
  else if (value && typeof value === 'object')
    for (const item of Object.values(value)) stagedPaths(item, staging, found);
}

function replacePaths(value: unknown, labels: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') return labels.get(value) ?? value;
  if (Array.isArray(value)) return value.map((item: unknown) => replacePaths(item, labels));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replacePaths(item, labels)]));
  return value;
}

/**
 * Return each staged image the result or invocation names as an image block for a vision route; every other output
 * is named, never returned. The labels replace the staging paths, which are removed after the call.
 */
async function presentOutputs(
  named: readonly unknown[],
  staging: string,
  context: ToolExecutionContext,
  toolCallId: string,
): Promise<{ labels: ReadonlyMap<string, string>; images: ImageBlock[]; previews: unknown[] }> {
  const found = new Set<string>();
  for (const value of named) stagedPaths(value, staging, found);
  const labels = new Map<string, string>();
  const images: ImageBlock[] = [];
  const previews: unknown[] = [];
  for (const file of found) {
    const mimeType = IMAGE_MIME_TYPES[path.extname(file).toLowerCase()];
    if (!mimeType || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      labels.set(file, NOT_RETURNED);
      continue;
    }
    if (context.visionInputMode !== 'native') {
      labels.set(file, NO_VISION);
      continue;
    }
    const fileName = path.basename(file);
    const checked = await assertSafeImageAttachment(file, mimeType, fileName);
    const bytes = await fs.promises.readFile(file);
    images.push({ type: 'image', data: bytes.toString('base64'), mimeType: checked.mimeType });
    labels.set(file, `[image ${images.length} returned as an image block]`);
    if (context.sessionId)
      previews.push(
        await recordToolImagePreview({
          sessionId: context.sessionId,
          toolCallId,
          fileName,
          bytes,
          mimeType: checked.mimeType,
        }),
      );
  }
  return { labels, images, previews };
}

/** Authorize the operation in the staged context: protected inputs need an approval an observation never has. */
async function runObservation(
  call: RdcCall,
  request: { operation: string; args: Record<string, unknown> },
  context: ToolExecutionContext,
  scope: RdcCallScope,
): Promise<{ payload: RdcNativeEnvelope; args: Record<string, unknown> }> {
  const { definition, args, protectedPaths } = authorizeRdcOperation(
    request.operation,
    request.args,
    context,
    scope.replaySessionId,
    scope.frozenCaptureId,
  );
  if (protectedPaths.length > 0)
    throw new AppError(
      'RDC_EXECUTION_DENIED',
      `Protected input ${protectedPaths.join(', ')} needs an approval a read-only observation cannot ask for.`,
    );
  const outputs = new RdcOutputFiles(definition, args, context, request.args);
  call.admit({ operation: request.operation, definition, args, outputs });
  await call.readEntry();
  const payload = await call.native();
  await call.restoreEntry();
  call.settle();
  const published = outputs.publish(payload);
  outputs.commit();
  return { payload: published, args };
}

function observationScope(
  context: ToolExecutionContext,
  binding: RdcTurnBinding,
  toolCallId: string,
  signal: AbortSignal | undefined,
): RdcCallScope {
  const lease = assertRdcLeaseBinding(context);
  return {
    sessionId: context.sessionId!,
    projectId: context.projectId!,
    observedSessionId: replayIncarnation(lease).sessionId,
    lease,
    replaySessionId: lease.runtimeContext.replaySessionId!,
    frozenCaptureId: binding.identity!.runtimeContext?.captureFileId,
    cli: binding.cli,
    toolCallId,
    signal,
    readOnly: true,
  };
}

/**
 * Run one read-only catalog operation on the owning replay, or answer a query over the operations one may call.
 * Outputs go to a private staging directory that is removed afterwards; the replay is returned to its entry event.
 */
export async function observeRdcOperation(
  request: RdcObservationRequest,
  toolCallId: string,
  signal: AbortSignal | undefined,
  context: ToolExecutionContext | undefined,
): Promise<AgentToolResult<Record<string, unknown>>> {
  signal?.throwIfAborted();
  const scope = observationScope(context!, context!.rdcBinding!, toolCallId, signal);
  const binding = context!.rdcBinding!;
  const view = rdcCatalogView(binding, isReadOnlyRdcObservation);
  if ('discovery' in request) {
    // A contract is described for any frozen operation, including those this observation cannot run.
    if (request.discovery.kind === 'describe') return discoverRdcOperations(request.discovery, rdcCatalogView(binding));
    return discoverRdcOperations(request.discovery, view);
  }
  const definition = assertObservable(request.operation, binding, view, context!);
  const staging = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rdc-observation-'));
  try {
    const outputs = withStagedOutputs(definition, request.args, staging);
    const staged = { operation: request.operation, args: outputs.args };
    return await withTemporaryPathAccess(context, [staging], async (scoped) => {
      const replayState = replayStateAt(rdcExecutionReceipts, binding.identity!);
      const startedAt = Date.now();
      const observed = await runRdcCall(scope, (call) => runObservation(call, staged, scoped!, scope));
      const invocation = {
        ...rdcInvocationRecord(request.operation, observed.args),
        startedAt,
        completedAt: Date.now(),
      };
      const presented = await presentOutputs([observed.payload, invocation], staging, scoped!, toolCallId);
      const identity = rdcExecutionIdentity(scope);
      const text = JSON.stringify({
        result: replacePaths(observed.payload, presented.labels),
        rdcExecutionIdentity: identity,
        invocation: replacePaths(invocation, presented.labels),
        replayState,
        ...(outputs.notes.length ? { notes: outputs.notes } : {}),
      });
      return {
        content: [{ type: 'text', text }, ...presented.images],
        details: {
          operation: request.operation,
          exitCode: 0,
          rdcExecutionIdentity: identity,
          invocation: replacePaths(invocation, presented.labels),
          replayState,
          ...(outputs.notes.length ? { notes: outputs.notes } : {}),
          ...(presented.previews.length ? { imagePreviews: presented.previews } : {}),
        },
      };
    });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
