import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { AppError } from '@shared/errors/appError';
import { safeResolvePath } from '../runtime/toolFiles';
import { rdcOutputIdentity, readRdcOutputIdentity, sameRdcOutput, type RdcOutputIdentity } from './rdcOutputIdentity';
import { canonicalJson } from './RdcOperationCatalog';
import type { RdcOperationDefinition } from './RdcOperationCatalog';
import type { ToolExecutionContext } from '../agent-runtime/agent/AgentTool';

export type RdcValidatedEvidence =
  | {
      kind: 'measurement';
      method: 'event_durations' | 'counters' | 'image' | 'frame_timing';
      conditionsFingerprint: string;
      values: unknown;
    }
  | { kind: 'intervention' | 'rollback'; replacementId: string };
export type ActiveReplacement = { replacementId: string; contextId: string; experimentId: string };
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
const eventId = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
function invalid(): never {
  throw new AppError('RDC_EVIDENCE_INVALID', 'native result does not provide supported execution evidence.');
}
export function isUnchangedShaderResult(definition: RdcOperationDefinition, result: Record<string, unknown>): boolean {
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
export function assertMeasurementInputs(definition: RdcOperationDefinition, args: Record<string, unknown>): void {
  if (
    definition.evidence_kind !== 'measurement' ||
    !definition.path_inputs.some((entry) => entry.name === 'output_path' && entry.access === 'write')
  )
    return;
  if (typeof args.output_path !== 'string')
    throw new AppError(
      'RDC_EVIDENCE_INVALID',
      `${definition.name} signs an image measurement from the file the host publishes: args.output_path must be a file path string.`,
    );
  const format = args.file_format;
  if (format !== undefined && !(typeof format === 'string' && SIGNABLE_IMAGE_FORMATS.includes(format.toLowerCase())))
    throw new AppError(
      'RDC_EVIDENCE_INVALID',
      `args.file_format ${JSON.stringify(format)} cannot be signed as an image measurement; use one of ${SIGNABLE_IMAGE_FORMATS.join(', ')}, or omit it for png.`,
    );
}
export function verifyRollbackIdentity(
  definition: RdcOperationDefinition,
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
    throw new AppError('RDC_EVIDENCE_INVALID', 'rollback must match a host-verified intervention for this experiment.');
}
export async function validateExecutionEvidence(
  definition: RdcOperationDefinition,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
  context: ToolExecutionContext & { publishedImage?: RdcOutputIdentity },
  contextId: string,
  experimentId: string,
  activeReplacements: readonly ActiveReplacement[] = [],
): Promise<RdcValidatedEvidence> {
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
  if (result.frame_timing && typeof result.frame_timing === 'object') {
    const timing = result.frame_timing as Record<string, unknown>;
    const sampling = timing.sampling as Record<string, unknown> | undefined;
    const range = timing.range as Record<string, unknown> | undefined;
    const captureId = context.rdcBinding?.identity?.runtimeContext?.captureFileId;
    const expectedReplacements = activeReplacements
      .filter((entry) => entry.contextId === contextId)
      .map((entry) => entry.replacementId)
      .sort();
    if (
      !captureId ||
      result.capture_file_id !== captureId ||
      timing.valid !== true ||
      timing.method !== 'gpu_timestamp_full_replay' ||
      timing.unit !== 'seconds' ||
      timing.scope !== 'single_queue_complete_replay' ||
      timing.includes_initial_contents !== false ||
      timing.includes_replay_scheduling_gaps !== true ||
      timing.original_application_frame_time !== false ||
      !Array.isArray(timing.samples) ||
      timing.samples.length !== (args.samples ?? 3) ||
      timing.samples.some((value) => !finite(value) || Number(value) <= 0) ||
      sampling?.samples !== (args.samples ?? 3) ||
      sampling.warmup !== (args.warmup ?? 1) ||
      range?.first_event_id !== 1 ||
      !eventId(range.last_event_id) ||
      Number(range.last_event_id) < 1 ||
      !Array.isArray(result.replacement_ids) ||
      canonicalJson([...result.replacement_ids].sort()) !== canonicalJson(expectedReplacements)
    )
      invalid();
    return {
      kind: 'measurement',
      method: 'frame_timing',
      conditionsFingerprint: digest({
        captureId,
        method: timing.method,
        scope: timing.scope,
        unit: timing.unit,
        range,
        sampling,
        includesInitialContents: false,
        includesReplaySchedulingGaps: true,
      }),
      values: timing.samples,
    };
  }
  if (Array.isArray(result.event_durations)) {
    // Rows come from the native result as parsed JSON, so an entry may be null.
    const entries = result.event_durations as (Record<string, unknown> | null)[];
    if (
      !entries.length ||
      entries.some((row) => !row || !eventId(row.event_id) || !finite(row.duration_us) || Number(row.duration_us) < 0)
    )
      invalid();
    const rows = entries as Record<string, unknown>[];
    if (new Set(rows.map((row) => row.event_id)).size !== rows.length) invalid();
    const samples = [...rows].sort((a, b) => Number(a.event_id) - Number(b.event_id));
    return {
      kind: 'measurement',
      method: 'event_durations',
      conditionsFingerprint: digest({ events: samples.map((row) => row.event_id), unit: 'us' }),
      values: samples.map((row) => row.duration_us),
    };
  }
  if (result.perf && typeof result.perf === 'object') {
    const rows = (result.perf as Record<string, unknown>).samples;
    if (
      !Array.isArray(rows) ||
      !rows.length ||
      rows.some((row) => !row || !eventId(row.event_id) || !Number.isSafeInteger(row.counter_id) || !finite(row.value))
    )
      invalid();
    const samples = [...rows].sort((a, b) => a.event_id - b.event_id || a.counter_id - b.counter_id);
    const identities = samples.map((row) => [row.event_id, row.counter_id, row.counter_name ?? '']);
    if (new Set(identities.map((row) => JSON.stringify(row))).size !== samples.length) invalid();
    return {
      kind: 'measurement',
      method: 'counters',
      conditionsFingerprint: digest(identities),
      values: samples.map((row) => row.value),
    };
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
  expected: RdcOutputIdentity,
): Promise<{ sha256: string; bytes: number }> {
  const handle = await fs.promises.open(file, 'r');
  let values: { sha256: string; bytes: number };
  try {
    const stat = await handle.stat({ bigint: true });
    if (
      !stat.isFile() ||
      stat.size <= 0n ||
      stat.size > 64n * 1024n * 1024n ||
      !sameRdcOutput(expected, rdcOutputIdentity(file, stat))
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
    if (!sameRdcOutput(expected, rdcOutputIdentity(file, await handle.stat({ bigint: true })))) invalid();
    values = { sha256: hash.digest('hex'), bytes: Number(stat.size) };
  } finally {
    await handle.close();
  }
  if (!sameRdcOutput(expected, readRdcOutputIdentity(file))) invalid();
  return values;
}
