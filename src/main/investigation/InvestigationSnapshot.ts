import * as path from 'path';
import {
  type ChallengeRecord,
  type ClaimRecord,
  type EvidenceRecord,
  type ExperimentRecord,
  type InvestigationArtifactKind,
  type InvestigationArtifactManifest,
  type InvestigationContentRef,
  type InvestigationRecord,
  type InvestigationReport,
  type WorldState,
} from '@shared/types/renderdocInvestigation';
import { artifactHashMismatch, SessionArtifactError } from '../sessions/artifacts/sessionArtifactContract';
import { InvestigationError, isInvestigationStoreDegraded, toInvestigationError } from './investigationErrors';
import { assertExecutionEvidence } from './investigationExecutionEvidence';
import { formatInvestigationContentHash, hashesEqual, sha256Prefixed } from './investigationHash';
import { assertReportContractPresent, type InvestigationLookup } from './investigationInvariants';
import { requireInvestigationKind } from './investigationKindRegistry';
import {
  assertInvestigationIndexIntegrity,
  assertTripleContentHash,
  isReadySourceDriftError,
  parseVerifiedRecordBody,
  parseVerifiedRecordBodyOf,
  type VerifiedIndexArtifact,
} from './investigationReadIntegrity';
import {
  artifactIdFromContentUri,
  directoryHasJson,
  emptyIndex,
  graphEntries,
  headVersion,
  INDEX_URI,
  type InvestigationIndexDocument,
  type InvestigationIndexEntry,
} from './investigationRecordKeys';
import {
  InvestigationArtifactManifestSchema,
  InvestigationIndexDocumentSchema,
  parseInvestigationRecord,
  type InvestigationRecordByType,
} from './investigationRecordSchemas';
import { mayNeedRepair, staleReadyRepair, supersededDependentRepairs } from './investigationRepairs';
import { hasInvestigationTxnResidue, type InvestigationTxnMutation } from './investigationTxn';
import { requireCanonicalWriteMission, type InvestigationReadResult } from './investigationArtifactWrite';
import { readableRecord } from './reportResolution';
import type { InvestigationFiles } from './investigationFiles';
import type { InvestigationMutationReader } from './investigationArtifactMutations';
import type { InvestigationRecordChecks } from './investigationRecordChecks';
import type { InvestigationRecordType } from '@shared/types/renderdocInvestigation';
import type { GpuExecutionReceipts } from '../gpu-tool/GpuExecutionReceipts';
import type { SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';

/** The kinds whose records carry their own id, which an Agent may cite in place of an artifactId. */
const RECORD_ID_KINDS = ['world_state', 'evidence', 'claim', 'experiment', 'challenge', 'checkpoint'] as const;

/** What a snapshot shares with the service that opened it. */
export interface InvestigationSnapshotHost {
  resolver: SessionArtifactResolver;
  receiptStore: GpuExecutionReceipts;
  recordChecks: InvestigationRecordChecks;
}

type Settled<T> = { value: T } | { error: unknown };

function settle<T>(work: () => T): Settled<T> {
  try {
    return { value: work() };
  } catch (error) {
    return { error };
  }
}

function take<T>(settled: Settled<T>): T {
  if ('error' in settled) throw settled.error;
  return settled.value;
}

/**
 * One session's investigation records as they stood when the snapshot was opened. Every query answers from the files
 * read then, so any number of them cost one read of the store. A store that failed its integrity check still opens: the
 * queries that rest on the check throw its failure, and `projection` lists what the index says.
 */
export class InvestigationSnapshot {
  /** The index with everything the integrity check verified, or why the check failed. */
  private readonly checked: Settled<{
    index: InvestigationIndexDocument;
    verified: ReadonlyMap<string, VerifiedIndexArtifact>;
  }>;
  private readonly listed: Settled<InvestigationIndexDocument>;
  private readonly invariants = new Map<string, Settled<void>>();
  private readonly ready = new Map<string, Settled<void>>();
  private readonly verifiedLookup: InvestigationLookup;

  constructor(
    readonly sessionId: string,
    /** What the store's files held; an unchanged store opens with the same object. */
    readonly files: InvestigationFiles,
    private readonly host: InvestigationSnapshotHost,
  ) {
    this.listed = settle(() => this.readIndexDocument());
    this.checked = settle(() => {
      const index = take(this.listed);
      return {
        index,
        verified: assertInvestigationIndexIntegrity(index, {
          readManifest: (uri) => this.readJson(uri),
          readContent: (uri) => ({ ...this.files.read(uri), truncated: false }),
          parseManifest,
        }),
      };
    });
    this.verifiedLookup = this.buildLookup(true);
  }

  /** The verified index; throws what the integrity check found. */
  get index(): InvestigationIndexDocument {
    return take(this.checked).index;
  }

  /** The record an artifactId, a content URI or a record id names, checked and copied for its reader. */
  record(ref: string, expectedHash?: string): InvestigationReadResult {
    const entry = this.findRef(ref, expectedHash);
    if (!entry) throw new InvestigationError('INVESTIGATION_NOT_FOUND', ref);
    const manifest = parseManifest(this.readJson(entry.manifestUri));
    const content = this.files.read(entry.contentUri);
    if (expectedHash && !hashesEqual(expectedHash, content.hash)) throw artifactHashMismatch(content.hash);
    assertTripleContentHash(entry.contentHash, manifest.contentHash, content.text, content.hash);
    const record = this.reader.readRecordBody(entry);
    if (manifest.status === 'ready') this.assertReadyOnce(entry, manifest);
    // A superseded version remains readable for audit and compaction, while its replacement owns the current semantic
    // invariants. Hash, schema, manifest and index integrity are still checked above.
    if (isLive(entry)) this.assertInvariants(entry);
    return {
      manifest,
      record,
      contentUri: entry.contentUri,
      contentHash: formatInvestigationContentHash(content.hash),
    };
  }

  /**
   * The index entry a reference names. An artifactId, or the content URI of a record, names that version. A record id
   * (worldStateId, evidenceId, claimId, experimentId, challengeId, checkpointId) names the version `expectedHash`
   * pins, else its current version, so an Agent can cite a record by the id it reads in a task.
   */
  findRecordRef(ref: string, expectedHash?: string): InvestigationIndexEntry | null {
    return this.findRef(ref, expectedHash) ?? null;
  }

  /** `findRecordRef`, refusing an id that names nothing in the session. */
  resolveRecordRef(id: string, expectedHash?: string): InvestigationIndexEntry {
    const entry = this.findRef(id, expectedHash);
    if (!entry) throw new InvestigationError('INVESTIGATION_NOT_FOUND', id);
    return entry;
  }

  /** The newest version of the record `entry` is a version of. */
  currentVersion(entry: InvestigationIndexEntry): InvestigationIndexEntry {
    return headVersion(this.index.artifacts, entry);
  }

  /** Every version of one record, oldest first, in any status. */
  recordVersions(kind: InvestigationArtifactKind, recordKey: string): InvestigationIndexEntry[] {
    return this.index.artifacts.filter((entry) => entry.kind === kind && entry.recordKey === recordKey);
  }

  /** The index entry a manifest artifact ID names, in any status. */
  indexEntry(artifactId: string): InvestigationIndexEntry | null {
    return this.index.artifacts.find((entry) => entry.artifactId === artifactId) ?? null;
  }

  /** The exact current artifact that supplies a semantic ID, including a member of a ClaimSet or EvidencePack. */
  currentRecordVersion(
    kind: 'claim' | 'evidence' | 'experiment' | 'challenge' | 'world_state' | 'checkpoint',
    recordKey: string,
  ): InvestigationIndexEntry | null {
    const entry = this.findRecord(kind, recordKey)?.entry;
    return entry && isLive(entry) ? entry : null;
  }

  /**
   * The session's current Evidence, each evidenceId once with the version a lookup resolves: a standalone record over a
   * pack item, a later artifact over an earlier one. A body that no longer reads is left out of this search.
   */
  currentEvidence(): EvidenceRecord[] {
    const live = this.index.artifacts.filter((entry) => entry.status !== 'superseded');
    const byId = new Map<string, EvidenceRecord>();
    for (const entry of live.filter((item) => item.kind === 'evidence_pack')) {
      for (const pack of readableRecord(() => this.reader.readRecordBodyOf(entry, 'EvidencePack')))
        for (const item of pack.items) byId.set(item.evidenceId, item);
    }
    for (const entry of live.filter((item) => item.kind === 'evidence')) {
      for (const record of readableRecord(() => this.reader.readRecordBodyOf(entry, 'EvidenceRecord')))
        byId.set(record.evidenceId, record);
    }
    return [...byId.values()];
  }

  /** The index entries a filter keeps, with the invariants of every live graph record among them checked. */
  list(filter?: { kind?: string; status?: string }): InvestigationIndexEntry[] {
    const entries = this.index.artifacts.filter(
      (entry) => (!filter?.kind || entry.kind === filter.kind) && (!filter?.status || entry.status === filter.status),
    );
    for (const entry of graphEntries(entries)) if (isLive(entry)) this.assertInvariants(entry);
    return entries;
  }

  /** Every record of the graph. Presentation records (visual reports) are not graph nodes and are read one at a time. */
  graphRecords(): InvestigationReadResult[] {
    return graphEntries(this.list()).map((entry) => this.record(entry.artifactId));
  }

  /** What the index lists, for a display that shows a damaged store as degraded instead of failing. */
  projection(): { artifacts: InvestigationIndexEntry[]; storeDegraded: boolean } {
    try {
      const index = take(this.listed);
      // A repair the failed check held back would change which records are listed as current.
      return { artifacts: mayNeedRepair(index) ? this.index.artifacts : index.artifacts, storeDegraded: false };
    } catch (error) {
      if (isInvestigationStoreDegraded(error)) return { artifacts: [], storeDegraded: true };
      throw error;
    }
  }

  /** Each indexed record's manifest, or null where it does not read. */
  manifests(): Map<string, InvestigationArtifactManifest | null> {
    return new Map(
      take(this.listed).artifacts.map((entry) => {
        const manifest = settle(() => parseManifest(this.readJson(entry.manifestUri)));
        return [entry.artifactId, 'value' in manifest ? manifest.value : null];
      }),
    );
  }

  /** Current records by id, each checked against its invariants the first time it is asked for. */
  lookup(): InvestigationLookup {
    return this.verifiedLookup;
  }

  /** Current records by id as stored, for a write that judges them itself. */
  storedLookup(): InvestigationLookup {
    return this.buildLookup(false);
  }

  /** Record bodies and documents as stored, each its reader's own copy. */
  readonly reader: InvestigationMutationReader = {
    readRecordBody: (entry) => this.verifiedBody(entry) ?? parseVerifiedRecordBody(entry, this.content(entry)),
    readRecordBodyOf: <Type extends InvestigationRecordType>(entry: InvestigationIndexEntry, recordType: Type) => {
      // The check parsed the body with the schema of the entry's own record type.
      const record =
        entry.recordType === recordType ? (this.verifiedBody(entry) as InvestigationRecordByType[Type] | null) : null;
      return record ?? parseVerifiedRecordBodyOf(entry, this.content(entry), recordType);
    },
    readJson: (uri) => this.readJson(uri),
    parseManifest,
  };

  /** Checks off the event loop the raw artifacts live records cite; true when one changed since the last check. */
  async warm(): Promise<boolean> {
    if ('error' in this.checked) return false;
    const { index, verified } = this.checked.value;
    const live = graphEntries(index.artifacts).filter(isLive);
    return this.host.recordChecks.warm(
      this.sessionId,
      live.flatMap((entry) => verified.get(entry.artifactId)?.record ?? []),
    );
  }

  /**
   * The writes this store needs before it is read: dependents of superseded records to retire, or a ready record whose
   * source is no longer the one it was made ready with. One repair at a time; none when all is in order.
   */
  repairs(): InvestigationTxnMutation[] {
    if ('error' in this.listed) return [];
    const failure = 'error' in this.checked ? this.checked.error : null;
    // A ready record left bound to a retired WorldState fails the check until the repair marks it stale.
    if (failure && !(failure instanceof InvestigationError && failure.code === 'INVESTIGATION_READY_DENIED')) return [];
    const index = this.listed.value;
    const superseded = settle(() => supersededDependentRepairs(this.reader, index));
    if ('value' in superseded && superseded.value.length) return superseded.value;
    if (failure) return [];
    for (const entry of index.artifacts) {
      if (entry.status !== 'ready') continue;
      const manifest = parseManifest(this.readJson(entry.manifestUri));
      const outcome = settle(() => this.assertReadyOnce(entry, manifest));
      if ('error' in outcome && isReadySourceDriftError(outcome.error)) return staleReadyRepair(index, entry, manifest);
    }
    return [];
  }

  /** Refuses a ready manifest whose sources, hash, body or WorldState binding do not hold in this store. */
  assertReady(
    manifest: InvestigationArtifactManifest,
    contentText: string,
    lookup: InvestigationLookup = this.storedLookup(),
  ): void {
    const kindEntry = requireInvestigationKind(manifest.kind);
    if (manifest.recordType !== kindEntry.recordType) {
      throw new InvestigationError('INVESTIGATION_READY_DENIED', 'recordType does not match Kind Registry');
    }
    if (manifest.sourceRefs.length < 1) {
      throw new InvestigationError('INVESTIGATION_READY_DENIED', 'ready requires sourceRefs.length >= 1');
    }
    for (const source of manifest.sourceRefs) this.assertSourceRef(source);
    if (!hashesEqual(manifest.contentHash, sha256Prefixed(contentText))) {
      throw new InvestigationError('INVESTIGATION_READY_DENIED', 'contentHash must equal sha256 of contentRef bytes');
    }
    let record: InvestigationRecord;
    try {
      record = parseInvestigationRecord(kindEntry.recordType, JSON.parse(contentText));
    } catch (error) {
      throw new InvestigationError(
        'INVESTIGATION_READY_DENIED',
        error instanceof Error ? error.message : String(error),
      );
    }
    this.host.recordChecks.resolveBoundWorldStateId(kindEntry.kind, record, manifest.worldStateId, lookup, true);
    if (kindEntry.kind === 'report') {
      const mission = requireCanonicalWriteMission(kindEntry.kind, manifest.mission, record);
      assertReportContractPresent(record as InvestigationReport, lookup, { mission });
    }
    parseManifest(manifest);
  }

  /** Actual native calls in execution order. Callers retain the responsibility for matching the phases and results. */
  signedExperimentCalls(experimentIds: ReadonlySet<string>) {
    return this.host.receiptStore
      .listWithRefs(this.sessionId)
      .filter(({ receipt }) => experimentIds.has(receipt.experimentId))
      .sort((a, b) => a.receipt.startedAt - b.receipt.startedAt || a.receipt.completedAt - b.receipt.completedAt)
      .map(({ receipt, ref }) => ({
        experimentId: receipt.experimentId,
        kind: receipt.evidence.kind,
        operation: receipt.operation,
        toolCallId: receipt.toolCallId,
        ref,
      }));
  }

  assertExecutionEvidence(experiment: ExperimentRecord): void {
    assertExecutionEvidence(this.sessionId, experiment, this.host.receiptStore);
  }

  hasSignedMeasurement(since: number | undefined, cited: readonly { uri: string; hash: string }[]): boolean {
    return this.host.receiptStore
      .listWithRefs(this.sessionId)
      .some(
        ({ receipt, ref }) =>
          receipt.evidence.kind === 'measurement' &&
          ((since !== undefined && receipt.startedAt >= since) ||
            cited.some((item) => item.uri === ref.uri && hashesEqual(item.hash, ref.expectedHash))),
      );
  }

  matchesMeasuredImage(measurement: InvestigationContentRef, uri: string, readHash: string): boolean {
    const { evidence } = this.host.receiptStore.read(this.sessionId, measurement);
    if (evidence.kind !== 'measurement' || evidence.method !== 'image') return false;
    const values = evidence.values;
    return (
      typeof values === 'object' &&
      values !== null &&
      'sha256' in values &&
      typeof values.sha256 === 'string' &&
      hashesEqual(values.sha256, readHash) &&
      this.host.recordChecks.assertContentRef(this.sessionId, uri, readHash).startsWith('image/')
    );
  }

  private findRef(ref: string, expectedHash?: string): InvestigationIndexEntry | undefined {
    const id = artifactIdFromContentUri(ref) ?? ref;
    return this.indexEntry(id) ?? this.findRecordVersion(id, expectedHash);
  }

  private findRecordVersion(recordId: string, expectedHash?: string): InvestigationIndexEntry | undefined {
    const versions = this.index.artifacts.filter((entry) => entry.recordKey === recordId);
    const pinned = expectedHash && versions.findLast((entry) => hashesEqual(entry.contentHash, expectedHash));
    if (pinned) return pinned;
    const current = new Map<string, InvestigationIndexEntry>();
    for (const kind of RECORD_ID_KINDS) {
      const entry = this.findRecord(kind, recordId)?.entry;
      if (entry) current.set(entry.artifactId, entry);
    }
    if (current.size > 1)
      throw new InvestigationError(
        'INVESTIGATION_REF_UNRESOLVED',
        `${recordId} names records of several kinds; cite one by artifactId: ${[...current.keys()].join(', ')}`,
      );
    return current.values().next().value;
  }

  private findRecord<T extends InvestigationRecord>(
    kind: InvestigationArtifactKind,
    recordKey: string,
  ): { record: T; entry: InvestigationIndexEntry } | null {
    const live = this.index.artifacts.filter((entry) => entry.status !== 'superseded');
    const standalone = live.filter((entry) => entry.kind === kind && entry.recordKey === recordKey).at(-1);
    // Historical lifecycle records stay readable by artifact ID, not as current semantic refs.
    if (standalone?.status === 'stale' && (kind === 'challenge' || kind === 'experiment')) return null;
    if (standalone) return { record: this.reader.readRecordBody(standalone) as T, entry: standalone };
    if (kind !== 'claim' && kind !== 'evidence') return null;
    for (const entry of live
      .filter((item) => item.kind === (kind === 'claim' ? 'claim_set' : 'evidence_pack'))
      .reverse()) {
      const match =
        kind === 'claim'
          ? this.reader.readRecordBodyOf(entry, 'ClaimSet').items.find((item) => item.claimId === recordKey)
          : this.reader.readRecordBodyOf(entry, 'EvidencePack').items.find((item) => item.evidenceId === recordKey);
      if (match) return { record: match as T, entry };
    }
    return null;
  }

  private buildLookup(verify: boolean): InvestigationLookup {
    const memo = new Map<string, InvestigationRecord | null>();
    const visiting = new Set<string>();
    const lookup = {} as InvestigationLookup;
    const find = <T extends InvestigationRecord>(kind: InvestigationArtifactKind, id: string): T | null => {
      const key = `${kind}:${id}`;
      if (memo.has(key)) return memo.get(key) as T | null;
      const record = this.findRecord<T>(kind, id)?.record ?? null;
      if (!record || !verify) {
        memo.set(key, record);
        return record;
      }
      if (visiting.has(key)) return record;
      visiting.add(key);
      try {
        this.host.recordChecks.assertRecordInvariants(this.sessionId, kind, record, lookup);
        memo.set(key, record);
        return record;
      } catch (error) {
        memo.clear();
        throw error;
      } finally {
        visiting.delete(key);
      }
    };
    lookup.getWorldState = (id) => find<WorldState>('world_state', id);
    lookup.getClaim = (id) => find<ClaimRecord>('claim', id);
    lookup.getEvidence = (id) => find<EvidenceRecord>('evidence', id);
    lookup.getExperiment = (id) => find<ExperimentRecord>('experiment', id);
    lookup.getChallenge = (id) => find<ChallengeRecord>('challenge', id);
    lookup.getArtifact = (id) => this.indexEntry(id);
    return lookup;
  }

  private assertInvariants(entry: InvestigationIndexEntry): void {
    let outcome = this.invariants.get(entry.artifactId);
    if (!outcome) {
      outcome = settle(() =>
        this.host.recordChecks.assertRecordInvariants(
          this.sessionId,
          entry.kind,
          this.reader.readRecordBody(entry),
          this.verifiedLookup,
        ),
      );
      this.invariants.set(entry.artifactId, outcome);
    }
    take(outcome);
  }

  private assertReadyOnce(entry: InvestigationIndexEntry, manifest: InvestigationArtifactManifest): void {
    let outcome = this.ready.get(entry.artifactId);
    if (!outcome) {
      outcome = settle(() => this.assertReady(manifest, this.files.read(entry.contentUri).text));
      this.ready.set(entry.artifactId, outcome);
    }
    take(outcome);
  }

  private assertSourceRef(source: { artifactId: string; expectedHash: string }): void {
    const entry = this.indexEntry(source.artifactId);
    if (!entry) {
      throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `source artifact ${source.artifactId}`, {
        invariantId: 'S-CTX-01',
      });
    }
    if (
      !hashesEqual(source.expectedHash, this.files.read(entry.contentUri).hash) ||
      !hashesEqual(source.expectedHash, entry.contentHash)
    )
      throw new InvestigationError(
        'INVESTIGATION_HASH_MISMATCH',
        `source ${source.artifactId} hash mismatch: expectedHash is not the hash of that version (${entry.contentHash}); omit expectedHash to cite it as it is`,
        { invariantId: 'S-CTX-01' },
      );
  }

  /** A graph record body the integrity check already parsed, when `entry` is the version it verified. */
  private verifiedBody(entry: InvestigationIndexEntry): InvestigationRecord | null {
    const item = 'value' in this.checked ? this.checked.value.verified.get(entry.artifactId) : undefined;
    return item?.record && hashesEqual(item.entry.contentHash, entry.contentHash) ? structuredClone(item.record) : null;
  }

  private content(entry: InvestigationIndexEntry) {
    return { ...this.files.read(entry.contentUri), truncated: false };
  }

  private readJson(uri: string): unknown {
    const { text } = this.files.read(uri);
    try {
      return JSON.parse(text);
    } catch (error) {
      throw toInvestigationError(error);
    }
  }

  private readIndexDocument(): InvestigationIndexDocument {
    let text: string;
    try {
      ({ text } = this.files.read(INDEX_URI));
    } catch (error) {
      if (error instanceof InvestigationError) throw error;
      if (error instanceof SessionArtifactError && error.code === 'ARTIFACT_NOT_FOUND') return this.absentIndex();
      throw new InvestigationError(
        'INVESTIGATION_INDEX_CORRUPT',
        error instanceof Error ? error.message : String(error),
      );
    }
    try {
      return InvestigationIndexDocumentSchema.parse(JSON.parse(text));
    } catch {
      throw new InvestigationError('INVESTIGATION_INDEX_CORRUPT', 'investigation index is corrupt');
    }
  }

  /** No index is an empty store, unless records or an unfinished transaction beside it say one was lost. */
  private absentIndex(): InvestigationIndexDocument {
    const { absolutePath, sessionPath } = this.host.resolver.resolve(this.sessionId, INDEX_URI);
    const root = path.dirname(absolutePath);
    if (directoryHasJson(path.join(root, 'records')) || directoryHasJson(path.join(root, 'manifests')))
      throw new InvestigationError('INVESTIGATION_INDEX_MISSING', 'investigation index is missing');
    if (hasInvestigationTxnResidue(sessionPath))
      throw new InvestigationError('INVESTIGATION_DEGRADED', 'partial investigation transaction is visible');
    return emptyIndex();
  }
}

const isLive = (entry: InvestigationIndexEntry): boolean => entry.status === 'ready' || entry.status === 'draft';

export function parseManifest(value: unknown): InvestigationArtifactManifest {
  try {
    return InvestigationArtifactManifestSchema.parse(value);
  } catch (error) {
    throw toInvestigationError(error);
  }
}
