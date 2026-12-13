import {
  INVESTIGATION_MISSIONS,
  type ChallengeRecord,
  type ClaimRecord,
  type ClaimSet,
  type EvidencePack,
  type EvidenceRecord,
  type ExperimentRecord,
  type InvestigationArtifactKind,
  type InvestigationMission,
  type InvestigationRecord,
  type InvestigationReport,
  type MissionCheckpoint,
} from '@shared/types/renderdocInvestigation';
import { InvestigationError } from './investigationErrors';
import { hashesEqual } from './investigationHash';
import { experimentWorldStateIds } from './investigationInvariants';
import { resolveInvestigationKind } from './investigationKindRegistry';
import { parseInvestigationRecord } from './investigationRecordSchemas';
import { artifactIdFromContentUri, recordKeyOf, type InvestigationIndexEntry } from './investigationRecordKeys';
import type { InvestigationArtifactService, InvestigationWriteInput } from './InvestigationArtifactService';

/**
 * Fills what the program already holds into an `investigation_write`, so the model restates nothing it only copies
 * from a record: the mission, the versions a ready record cites with their hashes, the source level a projection
 * repeats, and the record a rewrite replaces. Each fill is returned as a note for the tool result; a value the model
 * gave that contradicts the facts is left in place for the service to refuse.
 */

/** A write as the model sent it: the mission may be omitted and a source may be named without its hash. */
export type RequestedWrite = Omit<InvestigationWriteInput, 'mission'> & { mission: string };

/** What a delegated child may do with the owner's records; the owning session itself has no such limits. */
export interface DelegateLimits {
  /** Whether the child may replace this head version with `input`. */
  mayRevise(head: InvestigationIndexEntry, input: InvestigationWriteInput): boolean;
  /** The refusal for a write that names a record the child may not replace. */
  refusal(head: InvestigationIndexEntry): Error;
  /** Whether the child may cite this version, for sources the program derives. */
  mayCite(entry: InvestigationIndexEntry): boolean;
}

export interface PreparedWrite {
  input: InvestigationWriteInput;
  /** One `filled`, `revised` or `settled` line per thing the program did, for the tool result. */
  notes: string[];
}

interface Context {
  service: InvestigationArtifactService;
  session: string;
  delegate: DelegateLimits | null;
  /** The mission this turn works under: the approved plan's, or the planning Mission's; a delegated child inherits it. */
  turnMission: InvestigationMission | null;
  notes: string[];
}

type Raw = Record<string, unknown>;

function isRaw(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function prepareWrite(
  service: InvestigationArtifactService,
  session: string,
  requested: RequestedWrite,
  delegate: DelegateLimits | null,
  turnMission: InvestigationMission | null,
): PreparedWrite {
  const ctx: Context = { service, session, delegate, turnMission, notes: [] };
  let input = { ...requested, mission: requested.mission as InvestigationMission };
  input = { ...input, record: fillCompactProvenance(ctx, input.kind, input.record) };
  input = {
    ...input,
    sourceRefs: resolveSourceRefs(ctx, input.sourceRefs),
    worldStateId: resolveWorldState(ctx, input),
  };
  input = reviseExisting(ctx, input);
  const parsed = parseQuietly(input);
  const bodyRefs = parsed ? referencedEntries(ctx, parsed.kind, parsed.record) : [];
  if (input.status === 'ready' && !input.sourceRefs?.length) input = deriveSourceRefs(ctx, input, bodyRefs);
  if (!requested.mission) input = { ...input, mission: deriveMission(ctx, input, parsed?.record ?? null, bodyRefs) };
  return { input, notes: ctx.notes };
}

function parseQuietly(
  input: InvestigationWriteInput,
): { kind: InvestigationArtifactKind; record: InvestigationRecord } | null {
  const entry = resolveInvestigationKind(input.kind);
  if (!entry) return null;
  try {
    return { kind: entry.kind, record: parseInvestigationRecord(entry.recordType, input.record) };
  } catch {
    // The service parses the same body and refuses it with the schema error; derivation just has nothing to read.
    return null;
  }
}

/** A projection's source level and verification are the source Claim's; copy them when the model left them out. */
function fillCompactProvenance(ctx: Context, kind: string, record: unknown): unknown {
  if (!isRaw(record) || (kind !== 'claim' && kind !== 'claim_set')) return record;
  const items = kind === 'claim' ? [record] : Array.isArray(record.items) ? record.items.filter(isRaw) : [];
  const siblings = new Map(items.map((item) => [text(item.claimId), item] as const));
  const fillItem = (item: Raw): Raw => {
    if (!Array.isArray(item.compactProvenance)) return item;
    const compactProvenance = item.compactProvenance.map((entry: unknown) => {
      if (!isRaw(entry) || (entry.sourceEpistemicStatus && entry.sourceVerificationLevel)) return entry;
      const sourceId = text(entry.sourceClaimId);
      const source = sourceId ? (siblings.get(sourceId) ?? currentClaim(ctx, sourceId)) : undefined;
      if (!source) return entry;
      const filled = {
        ...entry,
        sourceEpistemicStatus: entry.sourceEpistemicStatus ?? source.epistemic,
        sourceVerificationLevel: entry.sourceVerificationLevel ?? source.verification,
      };
      ctx.notes.push(
        `filled\tcompactProvenance of ${String(item.claimId)} from ${sourceId}\tsourceEpistemicStatus=${String(filled.sourceEpistemicStatus)}, sourceVerificationLevel=${String(filled.sourceVerificationLevel)}`,
      );
      return filled;
    });
    return { ...item, compactProvenance };
  };
  return kind === 'claim'
    ? fillItem(record)
    : {
        ...record,
        items: Array.isArray(record.items)
          ? record.items.map((item) => (isRaw(item) ? fillItem(item) : item))
          : record.items,
      };
}

function currentClaim(ctx: Context, claimId: string): Pick<ClaimRecord, 'epistemic' | 'verification'> | undefined {
  const entry = ctx.service.currentRecordVersion(ctx.session, 'claim', claimId);
  if (!entry) return undefined;
  const { record } = ctx.service.readRecord(ctx.session, entry.artifactId);
  return entry.kind === 'claim_set'
    ? (record as ClaimSet).items.find((item) => item.claimId === claimId)
    : (record as ClaimRecord);
}

/** A source names a record id, an artifactId or a content URI; it resolves to one version with its hash pinned. */
function resolveSourceRefs(
  ctx: Context,
  refs: InvestigationWriteInput['sourceRefs'],
): InvestigationWriteInput['sourceRefs'] {
  return refs?.map((ref, index) => {
    const pinned = ref.expectedHash || undefined;
    const found = ctx.service.findRecordRef(ctx.session, ref.artifactId, pinned);
    if (!found)
      throw new InvestigationError(
        'INVESTIGATION_REF_UNRESOLVED',
        `sourceRefs[${index}] ${ref.artifactId} names no investigation record in this session; cite a record id, an artifactId or a content URI that investigation_list shows`,
      );
    const entry =
      pinned && hashesEqual(found.contentHash, pinned) ? found : ctx.service.currentVersion(ctx.session, found);
    if (!pinned)
      ctx.notes.push(`filled\tsourceRefs[${index}].expectedHash\t${entry.contentHash} (current ${entry.artifactId})`);
    return { artifactId: entry.artifactId, expectedHash: pinned ?? entry.contentHash };
  });
}

/** worldStateId names the WorldState by id, artifactId or content URI; the manifest keeps the id. */
function resolveWorldState(ctx: Context, input: InvestigationWriteInput): string | undefined {
  if (!input.worldStateId) return undefined;
  const entry = ctx.service.indexEntry(ctx.session, artifactIdFromContentUri(input.worldStateId) ?? input.worldStateId);
  return entry?.kind === 'world_state' ? entry.recordKey : input.worldStateId;
}

/**
 * A write that replaces a record becomes a new version of its current head. It names the record by `supersedes` (any
 * version, record id or content URI), by an existing `artifactId`, or by writing the record id it already holds. A
 * writer that may not replace the record is refused when it named it, and left to the duplicate-id refusal when it
 * only reused the id.
 */
function reviseExisting(ctx: Context, input: InvestigationWriteInput): InvestigationWriteInput {
  const named =
    input.supersedes ??
    (input.artifactId && ctx.service.indexEntry(ctx.session, input.artifactId) ? input.artifactId : undefined);
  let head: InvestigationIndexEntry | undefined;
  if (named) {
    const found = ctx.service.findRecordRef(ctx.session, named);
    if (!found)
      throw new InvestigationError(
        'INVESTIGATION_REF_UNRESOLVED',
        `supersedes ${named} names no investigation record in this session; name the record id, an artifactId or a content URI that investigation_list shows`,
      );
    head = ctx.service.currentVersion(ctx.session, found);
    if (ctx.delegate && !ctx.delegate.mayRevise(head, input)) throw ctx.delegate.refusal(head);
  } else {
    head = holderOfRecordId(ctx, input);
    if (head && ctx.delegate && !ctx.delegate.mayRevise(head, input)) return input;
  }
  if (!head) return input;
  if (head.artifactId !== input.supersedes)
    ctx.notes.push(`revised\t${head.recordKey || head.kind}\tsupersedes ${head.artifactId}`);
  return {
    ...input,
    supersedes: head.artifactId,
    artifactId: input.artifactId === named ? undefined : input.artifactId,
  };
}

/** The live standalone record that already holds the id this body carries, if the kind owns one id. */
function holderOfRecordId(ctx: Context, input: InvestigationWriteInput): InvestigationIndexEntry | undefined {
  const entry = resolveInvestigationKind(input.kind);
  if (!entry || !isRaw(input.record)) return undefined;
  const key = recordKeyOf(entry.kind, input.record as unknown as InvestigationRecord);
  if (typeof key !== 'string' || !key) return undefined;
  return ctx.service
    .recordVersions(ctx.session, entry.kind, key)
    .findLast((version) => version.status !== 'superseded');
}

/** The current versions of the records a body names by id, in the order it names them. */
function referencedEntries(
  ctx: Context,
  kind: InvestigationArtifactKind,
  record: InvestigationRecord,
): InvestigationIndexEntry[] {
  const found = new Map<string, InvestigationIndexEntry>();
  for (const { space, id } of bodyReferences(kind, record)) {
    const entry =
      space === 'artifact'
        ? ctx.service.indexEntry(ctx.session, id)
        : ctx.service.currentRecordVersion(ctx.session, space, id);
    if (entry) found.set(entry.artifactId, entry);
  }
  return [...found.values()];
}

type ReferenceSpace = 'claim' | 'evidence' | 'experiment' | 'challenge' | 'world_state' | 'artifact';

function bodyReferences(
  kind: InvestigationArtifactKind,
  record: InvestigationRecord,
): Array<{ space: ReferenceSpace; id: string }> {
  const refs: Array<{ space: ReferenceSpace; id: string | null | undefined }> = [];
  const add = (space: ReferenceSpace, ids: readonly (string | null | undefined)[] | undefined) =>
    refs.push(...(ids ?? []).map((id) => ({ space, id })));
  const claim = (item: ClaimRecord) => {
    add('world_state', [item.worldStateId]);
    add('experiment', [item.experimentId]);
    add('evidence', item.evidenceIds);
    add('claim', [
      ...(item.supports ?? []),
      ...(item.contradicts ?? []),
      ...(item.compactProvenance ?? []).map((entry) => entry.sourceClaimId),
    ]);
  };
  const evidence = (item: EvidenceRecord) => {
    add('world_state', [item.worldStateId]);
    add('claim', item.claimIds);
    add('experiment', [item.experimentId]);
  };
  if (kind === 'claim') claim(record as ClaimRecord);
  if (kind === 'claim_set') (record as ClaimSet).items.forEach(claim);
  if (kind === 'evidence') evidence(record as EvidenceRecord);
  if (kind === 'evidence_pack') (record as EvidencePack).items.forEach(evidence);
  if (kind === 'experiment') {
    const experiment = record as ExperimentRecord;
    add('claim', [experiment.hypothesisClaimId]);
    add('world_state', experimentWorldStateIds(experiment));
    add('evidence', experiment.rollback.verifyEvidenceIds);
  }
  if (kind === 'challenge') {
    const challenge = record as ChallengeRecord;
    add(challenge.targetRef.type, [challenge.targetRef.id]);
    add('claim', [challenge.resolutionClaimId]);
  }
  if (kind === 'checkpoint') {
    const checkpoint = record as MissionCheckpoint;
    add('world_state', [checkpoint.currentWorldStateId]);
    add('experiment', checkpoint.completedExperiments);
    add('claim', [...checkpoint.established, ...checkpoint.rejected]);
    add('artifact', checkpoint.criticalArtifactRefs);
  }
  if (kind === 'report') {
    const report = record as InvestigationReport;
    add('claim', report.claimIds);
    add('evidence', report.evidenceIds);
    add('experiment', report.experimentIds);
    add('artifact', report.reportContract?.artifactIds);
  }
  return refs.flatMap(({ space, id }) => (id ? [{ space, id }] : []));
}

/** A ready record cites the versions it rests on; when the model gave none, they are the records its body names. */
function deriveSourceRefs(
  ctx: Context,
  input: InvestigationWriteInput,
  bodyRefs: InvestigationIndexEntry[],
): InvestigationWriteInput {
  const replaced = input.supersedes;
  const cited = bodyRefs.filter((entry) => entry.artifactId !== replaced && (ctx.delegate?.mayCite(entry) ?? true));
  if (!cited.length)
    throw new InvestigationError(
      'INVESTIGATION_READY_DENIED',
      'ready requires sourceRefs.length >= 1, and this record names no record you may cite. Cite the records it rests on in sourceRefs (a record id, an artifactId or a content URI), or write it as a draft.',
    );
  ctx.notes.push(`filled\tsourceRefs\t${cited.map((entry) => `${entry.artifactId} ${entry.contentHash}`).join(', ')}`);
  return {
    ...input,
    sourceRefs: cited.map((entry) => ({ artifactId: entry.artifactId, expectedHash: entry.contentHash })),
  };
}

/**
 * The mission of a write that left it out: the record's own, else the one its references share, else the one every
 * record in the session shares. Several missions, or none, are refused with the values to choose from.
 */
function deriveMission(
  ctx: Context,
  input: InvestigationWriteInput,
  parsed: InvestigationRecord | null,
  bodyRefs: InvestigationIndexEntry[],
): InvestigationMission {
  const manifests = ctx.service.listManifests(ctx.session);
  const missionsOf = (entries: Iterable<InvestigationIndexEntry | { artifactId: string }>) =>
    new Set([...entries].flatMap((entry) => manifests.get(entry.artifactId)?.mission ?? []));
  const own = parsed && 'mission' in parsed ? parsed.mission : undefined;
  const referenced = missionsOf([
    ...bodyRefs,
    ...(input.sourceRefs ?? []),
    ...(input.supersedes ? [{ artifactId: input.supersedes }] : []),
  ]);
  const fromTurn = !own && !referenced.size ? ctx.turnMission : null;
  const candidates = own
    ? new Set([own])
    : referenced.size
      ? referenced
      : fromTurn
        ? new Set([fromTurn])
        : missionsOf([...manifests.keys()].map((artifactId) => ({ artifactId })));
  const [only] = candidates;
  if (candidates.size === 1 && only) {
    const source = own
      ? 'from the record'
      : referenced.size
        ? 'from the records it references'
        : fromTurn
          ? "from this turn's mission"
          : 'every record in this session has it';
    ctx.notes.push(`filled\tmission\t${only} (${source})`);
    return only;
  }
  throw new InvestigationError(
    'INVESTIGATION_SCHEMA_INVALID',
    `mission was omitted and cannot be derived (${candidates.size ? `the records involved span ${[...candidates].join(' and ')}` : 'the session has no records yet'}). Pass mission as one of ${INVESTIGATION_MISSIONS.join(' | ')}.`,
  );
}
