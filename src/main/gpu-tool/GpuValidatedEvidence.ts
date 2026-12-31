import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { AppError } from '@shared/errors/appError';
import { safeResolvePath } from '../runtime/toolFiles';
import { gpuOutputIdentity, readGpuOutputIdentity, sameGpuOutput, type GpuOutputIdentity } from './gpuOutputIdentity';
import { canonicalJson } from './GpuOperationCatalog';
import { gpuMetricRows, parseGpuMeasurementResult, type GpuMeasurementResult } from './gpuMeasurementResult';
import type { GpuOperationDefinition } from './GpuOperationCatalog';
import type { ToolExecutionContext } from '../agent-runtime/agent/AgentTool';

export type GpuValidatedEvidence =
  | {
      kind: 'measurement';
      method: 'event_durations' | 'counters' | 'image' | 'frame_timing';
      conditionsFingerprint: string;
      values: unknown;
    }
  | { kind: 'intervention' | 'rollback'; replacementId: string };
export type ActiveReplacement = { replacementId: string; contextId: string; experimentId: string };
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const eventId = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
function invalid(): never {
  throw new AppError('GPU_EVIDENCE_INVALID', 'native result does not provide supported execution evidence.');
}
export function isUnchangedShaderResult(definition: GpuOperationDefinition, result: Record<string, unknown>): boolean {
  if (
    definition.evidence_kind !== 'intervention' ||
    !definition.effects.includes('shader_replacement') ||
    result.status !== 'noop' ||
    !eventId(result.resolved_event_id)
  )
    return false;
  const replacement = result.replacement as Record<string, unknown> | undefined;
  const compile = replacement?.compile as Record<string, unknown> | undefined;
  const build = compile?.build_input as Record<string, unknown> | undefined;
  return (
    typeof result.replacement_id === 'string' &&
    result.replacement_id.length > 0 &&
    replacement?.replacement_id === result.replacement_id &&
    replacement.status === 'noop' &&
    replacement.resolved_event_id === result.resolved_event_id &&
    typeof replacement.original_shader_id === 'string' &&
    replacement.original_shader_id.length > 0 &&
    typeof replacement.original_shader_hash === 'string' &&
    /^[a-f0-9]{64}$/i.test(replacement.original_shader_hash) &&
    replacement.original_shader_hash === replacement.applied_to_shader_hash &&
    build?.status === 'unavailable'
  );
}
const SIGNABLE_IMAGE_FORMATS = ['png', 'jpg', 'jpeg', 'exr', 'hdr'];

/** Fields of a measurement that its signature depends on, checked before the native call can leave a result unsignable. */
export function assertMeasurementInputs(definition: GpuOperationDefinition, args: Record<string, unknown>): void {
  if (
    definition.evidence_kind !== 'measurement' ||
    !definition.path_inputs.some((entry) => entry.name === 'output_path' && entry.access === 'write')
  )
    return;
  if (typeof args.output_path !== 'string')
    throw new AppError(
      'GPU_EVIDENCE_INVALID',
      `${definition.name} signs an image measurement from the file the host publishes: args.output_path must be a file path string.`,
    );
  const format = args.file_format;
  if (format !== undefined && !(typeof format === 'string' && SIGNABLE_IMAGE_FORMATS.includes(format.toLowerCase())))
    throw new AppError(
      'GPU_EVIDENCE_INVALID',
      `args.file_format ${JSON.stringify(format)} cannot be signed as an image measurement; use one of ${SIGNABLE_IMAGE_FORMATS.join(', ')}, or omit it for png.`,
    );
}
export function verifyRollbackIdentity(
  definition: GpuOperationDefinition,
  args: Record<string, unknown>,
  contextId: string,
  experimentId?: string,
  activeReplacements: readonly ActiveReplacement[] = [],
): void {
  if (definition.evidence_kind !== 'rollback' || !experimentId) return;
  const replacementId = String(args.replacement_id);
  const known = activeReplacements.some(
    (entry) =>
      entry.replacementId === replacementId && entry.contextId === contextId && entry.experimentId === experimentId,
  );
  if (!known)
    throw new AppError('GPU_EVIDENCE_INVALID', 'rollback must match a host-verified intervention for this experiment.');
}
/** What each replay measurement operation must answer for the request that was made, before its values are signed. */
function metricMethod(
  operation: string,
  args: Record<string, unknown>,
  measurements: GpuMeasurementResult['measurements'],
): { method: 'frame_timing' | 'event_durations' | 'counters'; samples: number; warmup: number } {
  const frame = operation === 'metric.get_frame_timing';
  const samples = Number(args.samples ?? (frame ? 3 : 1));
  const warmup = Number(args.warmup ?? (frame ? 1 : 0));
  if (operation === 'metric.sample') return { method: 'counters', samples, warmup };
  if (!frame && operation !== 'metric.get_event_durations') invalid();
  const [single] = measurements;
  const unified = frame ? 'frame_gpu_duration' : 'gpu_duration';
  if (measurements.length !== 1 || single!.metric.unified !== unified || single!.metric.unit !== 'seconds') invalid();
  if (!frame) return { method: 'event_durations', samples, warmup };
  if (
    single!.scope !== 'frame' ||
    single!.method !== 'whole_replay_timestamps' ||
    single!.range.first_event_id !== 1 ||
    single!.range.last_event_id < 1
  )
    invalid();
  return { method: 'frame_timing', samples, warmup };
}

function validateMetricEvidence(
  definition: GpuOperationDefinition,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
  captureSha256: string | undefined,
  expectedReplacements: readonly string[],
): GpuValidatedEvidence {
  const parsed = parseGpuMeasurementResult(result);
  if (!parsed) invalid();
  const { conditions, measurements } = parsed;
  const { replacement_ids: replacementIds, ...workload } = conditions.workload;
  const expected = metricMethod(definition.name, args, measurements);
  if (
    !captureSha256 ||
    workload.capture_sha256 !== captureSha256 ||
    conditions.warmup !== expected.warmup ||
    canonicalJson([...replacementIds].sort()) !== canonicalJson(expectedReplacements)
  )
    invalid();
  const series = measurements.map((item) => ({
    metricId: item.metric.metric_id,
    unit: item.metric.unit,
    scope: item.scope,
    method: item.method,
    passes: item.passes,
    ...(item.scope === 'frame' ? { range: item.range } : {}),
  }));
  const basis = { conditions: { ...conditions, workload }, series, samples: expected.samples };
  if (expected.method === 'frame_timing') {
    const [frame] = measurements;
    if (frame!.scope !== 'frame' || frame!.samples.length !== expected.samples) invalid();
    return {
      kind: 'measurement',
      method: expected.method,
      conditionsFingerprint: digest(basis),
      values: frame!.samples,
    };
  }
  const events = measurements.flatMap((item) => (item.scope === 'event' ? item.events : []));
  const rows = gpuMetricRows(measurements);
  const complete =
    expected.method !== 'event_durations' ||
    events.every((event) => event.samples.every((sample) => sample !== null && sample >= 0));
  if (!rows?.length || !complete || events.some((event) => event.samples.length !== expected.samples)) invalid();
  return {
    kind: 'measurement',
    method: expected.method,
    conditionsFingerprint: digest({ ...basis, rows: rows.map((row) => [row.eventId, row.metricId]) }),
    values: rows.map((row) => row.value),
  };
}

export async function validateExecutionEvidence(
  definition: GpuOperationDefinition,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
  context: ToolExecutionContext & { publishedImage?: GpuOutputIdentity; captureSha256?: string },
  contextId: string,
  experimentId: string,
  activeReplacements: readonly ActiveReplacement[] = [],
): Promise<GpuValidatedEvidence> {
  if (definition.evidence_kind === 'intervention') {
    if (
      typeof result.replacement_id !== 'string' ||
      !result.replacement_id ||
      result.status !== 'applied' ||
      !eventId(result.resolved_event_id) ||
      !result.replacement ||
      typeof result.replacement !== 'object' ||
      (result.replacement as Record<string, unknown>).replacement_id !== result.replacement_id ||
      (result.replacement as Record<string, unknown>).status !== 'applied'
    )
      invalid();
    return { kind: 'intervention', replacementId: result.replacement_id };
  }
  if (definition.evidence_kind === 'rollback') {
    if (
      typeof result.replacement_id !== 'string' ||
      !result.replacement_id ||
      args.replacement_id !== result.replacement_id ||
      result.reverted !== true
    )
      invalid();
    verifyRollbackIdentity(definition, args, contextId, experimentId, activeReplacements);
    return { kind: 'rollback', replacementId: result.replacement_id };
  }
  if (definition.evidence_kind !== 'measurement') invalid();
  if (result.measurements !== undefined) {
    const expected = activeReplacements
      .filter((entry) => entry.contextId === contextId)
      .map((entry) => entry.replacementId)
      .sort();
    return validateMetricEvidence(definition, args, result, context.captureSha256, expected);
  }
  const imagePath = result.image_path ?? result.saved_path;
  if (typeof imagePath === 'string' && typeof args.output_path === 'string') {
    const resolved = safeResolvePath(imagePath, undefined, context);
    const expected = context.publishedImage;
    const resolvedEvent = result.resolved_event_id ?? args.event_id;
    if (!expected || resolved !== expected.path || !eventId(resolvedEvent)) invalid();
    const values = await readPublishedImage(resolved, expected);
    return {
      kind: 'measurement',
      method: 'image',
      conditionsFingerprint: digest({
        event: resolvedEvent,
        texture: result.texture_id ?? args.texture_id ?? null,
        width: result.width ?? null,
        height: result.height ?? null,
        format: result.selected_formats ?? args.file_format ?? 'png',
      }),
      values,
    };
  }
  return invalid();
}

async function readPublishedImage(
  file: string,
  expected: GpuOutputIdentity,
): Promise<{ sha256: string; bytes: number }> {
  const handle = await fs.promises.open(file, 'r');
  let values: { sha256: string; bytes: number };
  try {
    const stat = await handle.stat({ bigint: true });
    if (
      !stat.isFile() ||
      stat.size <= 0n ||
      stat.size > 64n * 1024n * 1024n ||
      !sameGpuOutput(expected, gpuOutputIdentity(file, stat))
    )
      invalid();
    const header = Buffer.alloc(10);
    await handle.read(header, 0, header.length, 0);
    if (!(
      header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      header.readUInt16BE(0) === 0xffd8 ||
      header.readUInt32LE(0) === 20000630 ||
      header.toString('ascii').startsWith('#?RADIANCE') ||
      header.toString('ascii').startsWith('#?RGBE')
    ))
      invalid();
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) hash.update(chunk);
    if (!sameGpuOutput(expected, gpuOutputIdentity(file, await handle.stat({ bigint: true })))) invalid();
    values = { sha256: hash.digest('hex'), bytes: Number(stat.size) };
  } finally {
    await handle.close();
  }
  if (!sameGpuOutput(expected, readGpuOutputIdentity(file))) invalid();
  return values;
}
