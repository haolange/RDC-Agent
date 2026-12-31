/**
 * Shader fingerprints and pass names a case can be found by again, read from the GPU tool results it cites: the host
 * derives them from recorded results, so a card never carries a key the model only remembered.
 */

import { z } from 'zod';
import { bareInvestigationHash, type EvidenceRecord } from '@shared/types/renderdocInvestigation';
import { KNOWLEDGE_CAPTURE_KEY_LIMIT } from '@shared/types/knowledge';
import { decodeArtifactJson } from '../sessions/artifacts/SessionArtifactJsonInspection';
import type { SessionArtifactLoad, SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';

export interface CaptureKeys {
  shaderFingerprints: string[];
  passNames: string[];
}

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const optionalHash = hash.nullable().optional().catch(undefined);
const NamedStepSchema = z.object({ name: z.string(), flags: z.object({ is_marker: z.boolean() }) });
/** Only the fields that identify a shader or the passes around one event; the rest of a result is not read. */
const ResultDataSchema = z.object({
  shaders: z.unknown().optional(),
  pipeline_state: z.object({ shaders: z.unknown() }).optional().catch(undefined),
  action: z
    .object({ marker_path: z.array(z.string()).nullable().optional() })
    .optional()
    .catch(undefined),
  parent_chain: z.array(NamedStepSchema).optional().catch(undefined),
});
const ToolResultSchema = z.object({
  source: z.object({ toolName: z.literal('gpu') }),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});
const ShaderSchema = z.object({ hash: optionalHash, l0: optionalHash, l1: optionalHash });
const CitingRecordSchema = z.object({ uri: z.string(), expectedHash: z.string() });

/** `shaders` is a list in pipeline state and a map by stage in a fingerprint result. */
function fingerprintsOf(shaders: unknown): string[] {
  const list = Array.isArray(shaders) ? shaders : shaders && typeof shaders === 'object' ? Object.values(shaders) : [];
  return list.flatMap((entry) => {
    const shader = ShaderSchema.safeParse(entry);
    return shader.success ? [shader.data.hash, shader.data.l0, shader.data.l1].filter((value) => !!value) : [];
  }) as string[];
}

function json(bytes: Buffer): unknown {
  try {
    return decodeArtifactJson(bytes, []).value;
  } catch {
    return undefined;
  }
}

/** The keys of one stored GPU tool result, or null when the document is not one. */
function keysOfToolResult(document: unknown): CaptureKeys | null {
  const envelope = ToolResultSchema.safeParse(document);
  if (!envelope.success) return null;
  const keys: CaptureKeys = { shaderFingerprints: [], passNames: [] };
  for (const block of envelope.data.content) {
    let payload: unknown;
    try {
      payload = block.type === 'text' ? JSON.parse(block.text ?? '') : undefined;
    } catch {
      continue;
    }
    const result = z.object({ result: z.object({ data: ResultDataSchema }) }).safeParse(payload);
    if (!result.success) continue;
    const { data } = result.data.result;
    keys.shaderFingerprints.push(...fingerprintsOf(data.shaders), ...fingerprintsOf(data.pipeline_state?.shaders));
    keys.passNames.push(...(data.action?.marker_path ?? []));
    keys.passNames.push(...(data.parent_chain ?? []).filter((step) => step.flags.is_marker).map((step) => step.name));
  }
  return keys;
}

interface Cited {
  results: z.infer<typeof CitingRecordSchema>[];
  evidenceIds: Set<string>;
}

/** The `artifactRefs` and `evidenceIds` anywhere in an investigation record: what its statements rest on. */
function collectCited(value: unknown, cited: Cited, depth = 0): Cited {
  if (!value || typeof value !== 'object' || depth > 6) return cited;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'artifactRefs' && Array.isArray(child)) {
      for (const item of child) {
        const ref = CitingRecordSchema.safeParse(item);
        if (ref.success) cited.results.push(ref.data);
      }
    } else if (key === 'evidenceIds' && Array.isArray(child)) {
      for (const id of child) if (typeof id === 'string') cited.evidenceIds.add(id);
    } else collectCited(child, cited, depth + 1);
  }
  return cited;
}

/**
 * The keys behind the loaded sources of a proposal item: each tool result it cites, and each tool result behind an
 * investigation record it cites, directly or through that record's Evidence. A nested result that no longer reads at
 * the cited bytes contributes nothing.
 */
export async function captureKeysOf(
  artifacts: Pick<SessionArtifactResolver, 'load'>,
  sessionId: string,
  sources: readonly SessionArtifactLoad[],
  evidence: () => readonly Pick<EvidenceRecord, 'evidenceId' | 'artifactRefs'>[],
): Promise<CaptureKeys> {
  const collected: CaptureKeys[] = [];
  const cited: Cited = { results: [], evidenceIds: new Set() };
  for (const source of sources) {
    const document = json(source.bytes);
    const direct = keysOfToolResult(document);
    if (direct) collected.push(direct);
    else collectCited(document, cited);
  }
  if (cited.evidenceIds.size) {
    for (const record of evidence()) {
      if (cited.evidenceIds.has(record.evidenceId)) cited.results.push(...record.artifactRefs);
    }
  }
  const results = new Map(cited.results.map((ref) => [`${ref.uri} ${ref.expectedHash}`, ref]));
  for (const ref of [...results.values()].slice(0, KNOWLEDGE_CAPTURE_KEY_LIMIT)) {
    const loaded = await artifacts.load(sessionId, ref.uri).catch(() => null);
    if (!loaded || ![loaded.hash, loaded.fileHash].includes(bareInvestigationHash(ref.expectedHash))) continue;
    const keys = keysOfToolResult(json(loaded.bytes));
    if (keys) collected.push(keys);
  }
  const unique = (values: string[]) =>
    [...new Set(values.map((value) => value.trim().slice(0, 256)).filter(Boolean))].slice(
      0,
      KNOWLEDGE_CAPTURE_KEY_LIMIT,
    );
  return {
    shaderFingerprints: unique(collected.flatMap((keys) => keys.shaderFingerprints)),
    passNames: unique(collected.flatMap((keys) => keys.passNames)),
  };
}
