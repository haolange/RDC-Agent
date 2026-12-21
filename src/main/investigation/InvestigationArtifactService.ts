import * as path from 'path';
import { generateEventId } from '@shared/utils/id';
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
import { SessionArtifactError } from '../sessions/artifacts/sessionArtifactContract';
import { RdcExecutionReceipts } from '../rdc/RdcExecutionReceipts';
import { SessionArtifactResolver, sessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';
import { missingImageReceipts } from '../sessions/artifacts/ToolReceiptImages';
import { formatInvestigationContentHash } from './investigationHash';
import { readCompleteInvestigationArtifact } from './investigationArtifactRead';
import { VerifiedIndexSnapshots } from './verifiedIndexSnapshots';
import { assertExecutionEvidence } from './investigationExecutionEvidence';
import { assertVisualValidationReceipted } from './experimentVisualValidation';
import { assertVisualReportWrite } from './surface/visualReportWriteCheck';
import { InvestigationError, isInvestigationStoreDegraded, toInvestigationError } from './investigationErrors';
import {
  collectStalePropagation,
  collectSupersededWorldStateDependents,
  collectSupersede,
  retiredRecordKeysForReplacement,
  upsertIndexEntry,
  withPendingInvestigationMutations,
  type InvestigationMutationReader,
} from './investigationArtifactMutations';
import {
  commitInvestigationTxn,
  hasInvestigationTxnResidue,
  recoverInvestigationTxn,
  withInvestigationTxnLock,
  type InvestigationTxnIo,
  type InvestigationTxnMutation,
} from './investigationTxn';
import { hashesEqual, serializeInvestigationJson, sha256Prefixed } from './investigationHash';
import {
  assertReadyObservedEvidence,
  assertReportContractPresent,
  type InvestigationLookup,
} from './investigationInvariants';
import { requireInvestigationKind } from './investigationKindRegistry';
import { assertClaimCitations, claimsOf } from './claimCitations';
import {
  assertInvestigationIndexIntegrity,
  assertReadySourcesUnchanged,
  assertTripleContentHash,
  parseRecordText,
  parseVerifiedRecordBody,
  parseVerifiedRecordBodyOf,
} from './investigationReadIntegrity';
import { InvestigationReadRepair } from './investigationReadRepair';
import { InvestigationRecordChecks } from './investigationRecordChecks';
import { readableRecord } from './reportResolution';
import {
  artifactIdFromContentUri,
  collectRecordKeys,
  collectSupersedeChain,
  contentUriFor,
  directoryHasJson,
  emptyIndex,
  graphEntries,
  headVersion,
  INDEX_URI,
  manifestUriFor,
  recordKeyOf,
  recordKeyToken,
  type InvestigationIndexDocument,
  type InvestigationIndexEntry,
} from './investigationRecordKeys';
import {
  InvestigationArtifactManifestSchema,
  InvestigationIndexDocumentSchema,
  parseInvestigationRecord,
} from './investigationRecordSchemas';
import {
  rejectOpaqueWriteInput,
  requireCanonicalWriteMission,
  type InvestigationArtifactServiceDeps,
  type InvestigationReadResult,
  type InvestigationWriteInput,
  type InvestigationWriteResult,
} from './investigationArtifactWrite';
import type { VisualReportRecord } from '@shared/types/investigationVisualReport';
import type { SurfaceEchoLine } from '@shared/types/surfaceSpec';

export type { InvestigationIndexDocument, InvestigationIndexEntry } from './investigationRecordKeys';
export type {
  InvestigationArtifactServiceDeps,
  InvestigationReadResult,
  InvestigationWriteInput,
  InvestigationWriteResult,
} from './investigationArtifactWrite';

/** The kinds whose records carry their own id, which an Agent may cite in place of an artifactId. */
const RECORD_ID_KINDS = ['world_state', 'evidence', 'claim', 'experiment', 'challenge', 'checkpoint'] as const;

export class InvestigationArtifactService {
  private readonly receiptStore: RdcExecutionReceipts;
  private readonly resolver: SessionArtifactResolver;
  private readonly recordChecks: InvestigationRecordChecks;
  private readonly now: () => Date;
  private readonly onPersistBoundary?: InvestigationArtifactServiceDeps['onPersistBoundary'];
  private readonly lockMaxAttempts?: number;
  private readonly lockedSessions = new Set<string>();
  private readonly verifiedIndexes = new Map<string, InvestigationIndexDocument>();
  private readonly indexSnapshots = new VerifiedIndexSnapshots();
  private readonly readRepair: InvestigationReadRepair;

  constructor(deps: InvestigationArtifactServiceDeps = {}) {
    this.resolver = deps.resolver ?? sessionArtifactResolver;
    this.receiptStore = deps.receiptStore ?? new RdcExecutionReceipts(this.resolver);
    this.recordChecks = new InvestigationRecordChecks({
      resolver: this.resolver,
      receiptStore: this.receiptStore,
      findIndexEntry: (sessionId, artifactId) => this.findIndexEntry(sessionId, artifactId),
      readIndex: (sessionId) => this.readIndex(sessionId),
      recordReader: (sessionId) => this.recordReader(sessionId),
    });
    this.now = deps.now ?? (() => new Date());
    this.onPersistBoundary = deps.onPersistBoundary;
    this.lockMaxAttempts = deps.lockMaxAttempts;
    this.readRepair = new InvestigationReadRepair({
      readIndex: (sessionId) => this.readIndex(sessionId),
      readIndexSnapshot: (sessionId) => this.readIndexSnapshot(sessionId),
      readRecordBody: (sessionId, entry) => this.recordReader(sessionId).readRecordBody(entry),
      readRecordBodyOf: (sessionId, entry, recordType) =>
        this.recordReader(sessionId).readRecordBodyOf(entry, recordType),
      readJson: (sessionId: string, uri: string) => this.readJson(sessionId, uri),
      parseManifest: (value) => this.parseManifest(value),
      assertReady: (sessionId, manifest, contentText) => this.assertReady(sessionId, manifest, contentText),
      commitMutations: (sessionId, mutations) => this.commitMutations(sessionId, mutations),
    });
  }

  writeRecord(sessionId: string | null | undefined, input: InvestigationWriteInput): InvestigationWriteResult {
    this.assertSession(sessionId);
    return this.withSessionLock(sessionId, () => this.writeRecordLocked(sessionId, input));
  }

  /**
   * Evidence that cites a tool image without the tool result that produced it also cites that result, which the
   * owner's receipts name; an image no receipt lists is left for the record checks to refuse.
   */
  private withImageReceipts(sessionId: string, evidence: EvidenceRecord): EvidenceRecord {
    const receipts = missingImageReceipts(
      this.resolver,
      sessionId,
      evidence.artifactRefs.map((ref) => ref.uri),
    );
    if (!receipts.length) return evidence;
    return {
      ...evidence,
      artifactRefs: [
        ...evidence.artifactRefs,
        ...receipts.map((receipt) => ({ uri: receipt.uri, expectedHash: receipt.hash })),
      ],
    };
  }

  private writeRecordLocked(sessionId: string, input: InvestigationWriteInput): InvestigationWriteResult {
    rejectOpaqueWriteInput(input);
    const kindEntry = requireInvestigationKind(input.kind);
    let parsed: InvestigationRecord;
    try {
      parsed = parseInvestigationRecord(kindEntry.recordType, input.record);
    } catch (error) {
      throw new InvestigationError(
        'INVESTIGATION_SCHEMA_INVALID',
        error instanceof Error ? error.message : String(error),
      );
    }
    if (kindEntry.kind === 'evidence') parsed = this.withImageReceipts(sessionId, parsed as EvidenceRecord);
    const lookup = this.createRawLookup(sessionId);
    const mission = requireCanonicalWriteMission(kindEntry.kind, input.mission, parsed);
    this.recordChecks.assertRecordInvariants(sessionId, kindEntry.kind, parsed, lookup, mission);
    if (input.status === 'ready') assertReadyObservedEvidence(kindEntry.kind, parsed, lookup);
    if (kindEntry.kind === 'experiment') {
      this.assertExecutionEvidence(sessionId, parsed as ExperimentRecord);
      assertVisualValidationReceipted(this.resolver, sessionId, parsed as ExperimentRecord);
    }
    if (kindEntry.kind === 'report' && input.status === 'ready') {
      for (const id of (parsed as InvestigationReport).experimentIds) {
        const experiment = lookup.getExperiment(id);
        if (experiment) this.assertExecutionEvidence(sessionId, experiment);
      }
    }
    const echo =
      kindEntry.kind === 'visual_report'
        ? this.visualReportEcho(sessionId, parsed as VisualReportRecord, input, lookup)
        : assertClaimCitations(this.resolver, sessionId, claimsOf(kindEntry.kind, parsed), lookup);
    const artifactId = input.artifactId?.trim() || generateEventId('invart');
    const supersedes = input.supersedes?.trim() || undefined;
    this.assertUniqueIds(sessionId, {
      artifactId,
      kind: kindEntry.kind,
      record: parsed,
      supersedes,
    });
    const contentUri = contentUriFor(artifactId);
    const contentText = serializeInvestigationJson(parsed);
    const contentHash = sha256Prefixed(contentText);
    const requestedReady = input.status === 'ready';
    if (kindEntry.kind === 'report' && requestedReady) {
      assertReportContractPresent(parsed as InvestigationReport, lookup, { mission });
    }
    const sourceRefs = input.sourceRefs ?? [];
    const worldStateId = this.recordChecks.resolveBoundWorldStateId(
      kindEntry.kind,
      parsed,
      input.worldStateId,
      lookup,
      requestedReady,
    );
    const manifest: InvestigationArtifactManifest = {
      artifactId,
      mission,
      kind: kindEntry.kind,
      status: requestedReady ? 'ready' : 'draft',
      title: input.title.trim(),
      summary: input.summary.trim(),
      contentRef: contentUri,
      sourceRefs,
      contentHash: formatInvestigationContentHash(contentHash),
      recordType: kindEntry.recordType,
      worldStateId,
      supersedes,
      createdAt: input.createdAt ?? this.now().toISOString(),
    };
    if (requestedReady) {
      this.assertReady(sessionId, manifest, contentText, lookup);
    } else {
      this.parseManifest(manifest);
    }
    const mutations: InvestigationTxnMutation[] = [];
    const mutationReader = withPendingInvestigationMutations(this.recordReader(sessionId), mutations);
    let workingIndex = this.readIndexSnapshot(sessionId);
    if (
      kindEntry.kind === 'world_state' &&
      ((parsed as WorldState).validity === 'polluted' || (parsed as WorldState).validity === 'stale')
    ) {
      const stale = collectStalePropagation(mutationReader, (parsed as WorldState).worldStateId, workingIndex);
      mutations.push(...stale.mutations);
      workingIndex = stale.index;
    }
    let supersededArtifactId: string | undefined;
    if (manifest.supersedes) {
      const replaced = workingIndex.artifacts.find((entry) => entry.artifactId === manifest.supersedes);
      const retiredRecordKeys = retiredRecordKeysForReplacement(mutationReader, replaced, kindEntry.kind, parsed);
      const superseded = collectSupersede(mutationReader, manifest.supersedes, workingIndex, retiredRecordKeys);
      mutations.push(...superseded.mutations);
      workingIndex = superseded.index;
      supersededArtifactId = superseded.artifactId;
      if (
        kindEntry.kind === 'world_state' &&
        replaced?.kind === 'world_state' &&
        replaced.recordKey !== (parsed as WorldState).worldStateId
      ) {
        const stale = collectSupersededWorldStateDependents(mutationReader, replaced.recordKey, workingIndex);
        mutations.push(...stale.mutations);
        workingIndex = stale.index;
      }
    }
    if (requestedReady) assertReadySourcesUnchanged(sourceRefs, workingIndex);
    mutations.push({ uri: contentUri, text: contentText, role: 'content' });
    mutations.push({
      uri: manifestUriFor(artifactId),
      text: serializeInvestigationJson(manifest),
      role: 'manifest',
    });
    workingIndex = upsertIndexEntry(workingIndex, {
      artifactId,
      kind: kindEntry.kind,
      recordType: kindEntry.recordType,
      status: manifest.status,
      contentUri,
      manifestUri: manifestUriFor(artifactId),
      contentHash: manifest.contentHash,
      createdAt: manifest.createdAt,
      supersedes: manifest.supersedes,
      recordKey: recordKeyOf(kindEntry.kind, parsed),
    });
    mutations.push({
      uri: INDEX_URI,
      text: serializeInvestigationJson(workingIndex),
      role: 'index',
    });
    this.commitMutations(sessionId, mutations);
    return {
      manifest,
      contentUri,
      contentHash: manifest.contentHash,
      record: parsed,
      supersededArtifactId,
      ...(echo.length ? { echo } : {}),
    };
  }

  /** Checks a visual report write inside the session lock and returns what its bindings resolved to. */
  private visualReportEcho(
    sessionId: string,
    record: VisualReportRecord,
    input: InvestigationWriteInput,
    lookup: InvestigationLookup,
  ): SurfaceEchoLine[] {
    return assertVisualReportWrite(
      {
        sessionId,
        sources: {
          resolver: this.resolver,
          receipts: this.receiptStore,
          currentEvidence: () => this.currentEvidence(sessionId),
        },
        lookup,
        findEntry: (artifactId) => this.findIndexEntry(sessionId, artifactId),
        readReport: (entry) => this.recordReader(sessionId).readRecordBodyOf(entry, 'InvestigationReport'),
      },
      { record, status: input.status ?? 'draft', sourceRefs: input.sourceRefs ?? [] },
    );
  }

  readRecord(sessionId: string | null | undefined, artifactId: string, expectedHash?: string): InvestigationReadResult {
    this.assertSession(sessionId);
    return this.withSessionLock(sessionId, () => {
      this.readRepair.reconcileSupersededRecordDependents(sessionId);
      return this.readReconciledRecord(sessionId, artifactId, expectedHash);
    });
  }

  /**
   * The index entry a reference names. An artifactId, or the content URI of a record, names that version. A record id
   * (worldStateId, evidenceId, claimId, experimentId, challengeId, checkpointId) names the version `expectedHash`
   * pins, else its current version, so an Agent can cite a record by the id it reads in a task.
   */
  findRecordRef(
    sessionId: string | null | undefined,
    ref: string,
    expectedHash?: string,
  ): InvestigationIndexEntry | null {
    this.assertSession(sessionId);
    return this.withSessionLock(sessionId, () => this.resolveRef(sessionId, ref, expectedHash) ?? null);
  }

  /** The newest version of the record `entry` is a version of. */
  currentVersion(sessionId: string, entry: InvestigationIndexEntry): InvestigationIndexEntry {
    return this.withSessionLock(sessionId, () => headVersion(this.readIndex(sessionId).artifacts, entry));
  }

  private resolveRef(sessionId: string, ref: string, expectedHash?: string): InvestigationIndexEntry | undefined {
    const id = artifactIdFromContentUri(ref) ?? ref;
    return this.findIndexEntry(sessionId, id) ?? this.findRecordVersion(sessionId, id, expectedHash);
  }

  /** Every version of one record, oldest first, in any status. */
  recordVersions(sessionId: string, kind: InvestigationArtifactKind, recordKey: string): InvestigationIndexEntry[] {
    return this.withSessionLock(sessionId, () =>
      this.readIndex(sessionId).artifacts.filter((entry) => entry.kind === kind && entry.recordKey === recordKey),
    );
  }

  /** `findRecordRef`, refusing an id that names nothing in the session. */
  resolveRecordRef(sessionId: string | null | undefined, id: string, expectedHash?: string): InvestigationIndexEntry {
    const entry = this.findRecordRef(sessionId, id, expectedHash);
    if (!entry) throw new InvestigationError('INVESTIGATION_NOT_FOUND', id);
    return entry;
  }

  private findRecordVersion(
    sessionId: string,
    recordId: string,
    expectedHash?: string,
  ): InvestigationIndexEntry | undefined {
    const versions = this.readIndex(sessionId).artifacts.filter((entry) => entry.recordKey === recordId);
    const pinned = expectedHash && versions.findLast((entry) => hashesEqual(entry.contentHash, expectedHash));
    if (pinned) return pinned;
    const current = new Map<string, InvestigationIndexEntry>();
    for (const kind of RECORD_ID_KINDS) {
      const entry = this.findRecord(sessionId, kind, recordId)?.entry;
      if (entry) current.set(entry.artifactId, entry);
    }
    if (current.size > 1)
      throw new InvestigationError(
        'INVESTIGATION_REF_UNRESOLVED',
        `${recordId} names records of several kinds; cite one by artifactId: ${[...current.keys()].join(', ')}`,
      );
    return current.values().next().value;
  }

  private readReconciledRecord(sessionId: string, artifactId: string, expectedHash?: string): InvestigationReadResult {
    const entry = this.resolveRef(sessionId, artifactId, expectedHash);
    if (!entry) {
      throw new InvestigationError('INVESTIGATION_NOT_FOUND', artifactId);
    }
    let manifest = this.parseManifest(this.readJson(sessionId, entry.manifestUri));
    const content = this.readArtifact(sessionId, entry.contentUri, {
      expectedHash: expectedHash ? expectedHash.replace(/^sha256:/i, '') : undefined,
    });
    if (content.truncated) {
      throw new InvestigationError('INVESTIGATION_HASH_MISMATCH', 'contentRef read was truncated');
    }
    if (expectedHash && !hashesEqual(expectedHash, content.hash)) {
      throw new InvestigationError('INVESTIGATION_HASH_MISMATCH', 'expectedHash does not match content');
    }
    const contentText = content.text ?? '';
    assertTripleContentHash(entry.contentHash, manifest.contentHash, contentText, content.hash);
    const record = parseRecordText(entry, contentText || '{}');
    if (manifest.status === 'ready') {
      manifest = this.readRepair.refreshReadyOnRead(sessionId, entry, manifest, contentText);
    }
    // A superseded version remains readable for audit and compaction, while
    // its replacement owns the current semantic invariants. Hash, schema,
    // manifest, and index integrity are still checked above.
    if (entry.status === 'ready' || entry.status === 'draft') {
      this.assertIndexedRecordInvariants(sessionId, entry.kind, record);
    }
    return {
      manifest,
      record,
      contentUri: entry.contentUri,
      contentHash: formatInvestigationContentHash(content.hash),
    };
  }

  list(sessionId: string | null | undefined, filter?: { kind?: string; status?: string }): InvestigationIndexEntry[] {
    this.assertSession(sessionId);
    return this.withSessionLock(sessionId, () => {
      this.readRepair.reconcileSupersededRecordDependents(sessionId);
      const entries = this.readIndex(sessionId).artifacts.filter(
        (entry) => (!filter?.kind || entry.kind === filter.kind) && (!filter?.status || entry.status === filter.status),
      );
      const lookup = this.createLookup(sessionId);
      for (const entry of graphEntries(entries)) {
        if (entry.status !== 'ready' && entry.status !== 'draft') continue;
        this.recordChecks.assertRecordInvariants(
          sessionId,
          entry.kind,
          this.recordReader(sessionId).readRecordBody(entry),
          lookup,
        );
      }
      return entries;
    });
  }
  /**
   * Every record of the graph, reconciled once per locked archive; each body still receives full integrity checks.
   * Presentation records (visual reports) are not graph nodes and are read one at a time.
   */
  readGraphRecords(sessionId: string | null | undefined): InvestigationReadResult[] {
    this.assertSession(sessionId);
    return this.withSessionLock(sessionId, () =>
      graphEntries(this.list(sessionId)).map((entry) => this.readReconciledRecord(sessionId, entry.artifactId)),
    );
  }
  listForProjection(sessionId: string | null | undefined): {
    artifacts: InvestigationIndexEntry[];
    storeDegraded: boolean;
  } {
    this.assertSession(sessionId);
    try {
      return this.withSessionLock(sessionId, () => ({
        artifacts: this.readRepair.projectionIndex(sessionId).artifacts,
        storeDegraded: false,
      }));
    } catch (error) {
      if (isInvestigationStoreDegraded(error)) {
        return { artifacts: [], storeDegraded: true };
      }
      throw error;
    }
  }

  listManifests(sessionId: string | null | undefined): Map<string, InvestigationArtifactManifest | null> {
    this.assertSession(sessionId);
    return this.withSessionLock(sessionId, () => {
      const manifests = new Map<string, InvestigationArtifactManifest | null>();
      for (const entry of this.readIndexSnapshot(sessionId).artifacts) {
        try {
          manifests.set(entry.artifactId, this.parseManifest(this.readJson(sessionId, entry.manifestUri)));
        } catch {
          manifests.set(entry.artifactId, null);
        }
      }
      return manifests;
    });
  }

  assertReady(
    sessionId: string,
    manifest: InvestigationArtifactManifest,
    contentText: string,
    lookup: InvestigationLookup = this.createRawLookup(sessionId),
  ): void {
    const kindEntry = requireInvestigationKind(manifest.kind);
    if (manifest.recordType !== kindEntry.recordType) {
      throw new InvestigationError('INVESTIGATION_READY_DENIED', 'recordType does not match Kind Registry');
    }
    if (manifest.sourceRefs.length < 1) {
      throw new InvestigationError('INVESTIGATION_READY_DENIED', 'ready requires sourceRefs.length >= 1');
    }
    for (const source of manifest.sourceRefs) {
      this.recordChecks.assertSourceRef(sessionId, source);
    }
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
    this.recordChecks.resolveBoundWorldStateId(kindEntry.kind, record, manifest.worldStateId, lookup, true);
    if (kindEntry.kind === 'report') {
      const mission = requireCanonicalWriteMission(kindEntry.kind, manifest.mission, record);
      assertReportContractPresent(record as InvestigationReport, lookup, { mission });
    }
    this.parseManifest(manifest);
  }

  createLookup(sessionId: string): InvestigationLookup {
    return this.withSessionLock(sessionId, () => this.buildLookup(sessionId, true));
  }

  private createRawLookup(sessionId: string): InvestigationLookup {
    return this.buildLookup(sessionId, false);
  }

  private buildLookup(sessionId: string, verify: boolean): InvestigationLookup {
    const memo = new Map<string, InvestigationRecord | null>();
    const visiting = new Set<string>();
    const lookup = {} as InvestigationLookup;
    const take = <T extends InvestigationRecord>(kind: InvestigationArtifactKind, id: string): T | null => {
      if (!verify) return this.findRecord<T>(sessionId, kind, id)?.record ?? null;
      const key = `${kind}:${id}`;
      if (memo.has(key)) return memo.get(key) as T | null;
      const record = this.findRecord<T>(sessionId, kind, id)?.record;
      if (!record) {
        memo.set(key, null);
        return null;
      }
      if (visiting.has(key)) return record;
      visiting.add(key);
      try {
        this.recordChecks.assertRecordInvariants(sessionId, kind, record, lookup);
        memo.set(key, record);
        return record;
      } catch (error) {
        memo.clear();
        throw error;
      } finally {
        visiting.delete(key);
      }
    };
    lookup.getWorldState = (id) => take<WorldState>('world_state', id);
    lookup.getClaim = (id) => take<ClaimRecord>('claim', id);
    lookup.getEvidence = (id) => take<EvidenceRecord>('evidence', id);
    lookup.getExperiment = (id) => take<ExperimentRecord>('experiment', id);
    lookup.getChallenge = (id) => take<ChallengeRecord>('challenge', id);
    lookup.getArtifact = (id) => this.findIndexEntry(sessionId, id) ?? null;
    return lookup;
  }

  private assertIndexedRecordInvariants(
    sessionId: string,
    kind: InvestigationArtifactKind,
    record: InvestigationRecord,
  ): void {
    this.recordChecks.assertRecordInvariants(sessionId, kind, record, this.createLookup(sessionId));
  }

  /** Actual native calls in execution order. Callers retain the responsibility for matching the phases and results. */
  signedExperimentCalls(sessionId: string, experimentIds: ReadonlySet<string>) {
    return this.receiptStore
      .listWithRefs(sessionId)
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

  assertExecutionEvidence(sessionId: string, experiment: ExperimentRecord): void {
    assertExecutionEvidence(sessionId, experiment, this.receiptStore);
  }
  hasSignedMeasurement(
    sessionId: string,
    since: number | undefined,
    cited: readonly { uri: string; hash: string }[],
  ): boolean {
    return this.receiptStore
      .listWithRefs(sessionId)
      .some(
        ({ receipt, ref }) =>
          receipt.evidence.kind === 'measurement' &&
          ((since !== undefined && receipt.startedAt >= since) ||
            cited.some((item) => item.uri === ref.uri && hashesEqual(item.hash, ref.expectedHash))),
      );
  }
  matchesMeasuredImage(
    sessionId: string,
    measurement: InvestigationContentRef,
    uri: string,
    readHash: string,
  ): boolean {
    const { evidence } = this.receiptStore.read(sessionId, measurement);
    if (evidence.kind !== 'measurement' || evidence.method !== 'image') return false;
    const values = evidence.values;
    return (
      typeof values === 'object' &&
      values !== null &&
      'sha256' in values &&
      typeof values.sha256 === 'string' &&
      hashesEqual(values.sha256, readHash) &&
      this.recordChecks.assertContentRef(sessionId, uri, readHash).startsWith('image/')
    );
  }

  private recordReader(sessionId: string): InvestigationMutationReader {
    const content = (entry: InvestigationIndexEntry) => {
      const read = this.readArtifact(sessionId, entry.contentUri);
      return { ...read, text: read.text ?? '' };
    };
    return this.indexSnapshots.reader(sessionId, this.verifiedIndexes.get(sessionId), {
      readRecordBody: (entry) => parseVerifiedRecordBody(entry, content(entry)),
      readRecordBodyOf: (entry, recordType) => parseVerifiedRecordBodyOf(entry, content(entry), recordType),
      readJson: (uri) => this.readJson(sessionId, uri),
      parseManifest: (value) => this.parseManifest(value),
    });
  }

  /** The exact current artifact that supplies a semantic ID, including a member of a ClaimSet or EvidencePack. */
  currentRecordVersion(
    sessionId: string,
    kind: 'claim' | 'evidence' | 'experiment' | 'challenge' | 'world_state' | 'checkpoint',
    recordKey: string,
  ): InvestigationIndexEntry | null {
    return this.withSessionLock(sessionId, () => {
      const entry = this.findRecord(sessionId, kind, recordKey)?.entry;
      return entry && (entry.status === 'ready' || entry.status === 'draft') ? entry : null;
    });
  }

  /** The index entry a manifest artifact ID names, in any status. */
  indexEntry(sessionId: string, artifactId: string): InvestigationIndexEntry | null {
    return this.withSessionLock(sessionId, () => this.findIndexEntry(sessionId, artifactId) ?? null);
  }

  /**
   * The session's current Evidence, each evidenceId once with the version `findRecord` resolves: a standalone record
   * over a pack item, a later artifact over an earlier one. A body that no longer reads is left out of this search.
   */
  currentEvidence(sessionId: string): EvidenceRecord[] {
    return this.withSessionLock(sessionId, () => {
      const live = this.readIndex(sessionId).artifacts.filter((entry) => entry.status !== 'superseded');
      const reader = this.recordReader(sessionId);
      const byId = new Map<string, EvidenceRecord>();
      for (const entry of live.filter((item) => item.kind === 'evidence_pack')) {
        for (const pack of readableRecord(() => reader.readRecordBodyOf(entry, 'EvidencePack')))
          for (const item of pack.items) byId.set(item.evidenceId, item);
      }
      for (const entry of live.filter((item) => item.kind === 'evidence')) {
        for (const record of readableRecord(() => reader.readRecordBody(entry) as EvidenceRecord))
          byId.set(record.evidenceId, record);
      }
      return [...byId.values()];
    });
  }

  private findRecord<T extends InvestigationRecord>(
    sessionId: string,
    kind: InvestigationArtifactKind,
    recordKey: string,
  ): { record: T; entry: InvestigationIndexEntry } | null {
    const live = this.readIndex(sessionId).artifacts.filter((entry) => entry.status !== 'superseded');
    const standalone = live.filter((entry) => entry.kind === kind && entry.recordKey === recordKey).at(-1);
    // Historical lifecycle records stay readable by artifact ID, not as current semantic refs.
    if (standalone?.status === 'stale' && (kind === 'challenge' || kind === 'experiment')) return null;
    const reader = this.recordReader(sessionId);
    if (standalone) return { record: reader.readRecordBody(standalone) as T, entry: standalone };
    if (kind !== 'claim' && kind !== 'evidence') return null;
    for (const entry of live
      .filter((item) => item.kind === (kind === 'claim' ? 'claim_set' : 'evidence_pack'))
      .reverse()) {
      const match =
        kind === 'claim'
          ? reader.readRecordBodyOf(entry, 'ClaimSet').items.find((item) => item.claimId === recordKey)
          : reader.readRecordBodyOf(entry, 'EvidencePack').items.find((item) => item.evidenceId === recordKey);
      if (match) return { record: match as T, entry };
    }
    return null;
  }

  private findIndexEntry(sessionId: string, artifactId: string): InvestigationIndexEntry | undefined {
    return this.readIndex(sessionId).artifacts.find((entry) => entry.artifactId === artifactId);
  }

  /** The index after the full integrity check, remembered with the identity of every file the check read. */
  private verifyIndex(sessionId: string): InvestigationIndexDocument {
    const index = this.readIndexSnapshot(sessionId);
    const verified = assertInvestigationIndexIntegrity(index, {
      readManifest: (uri) => this.readJson(sessionId, uri),
      readContent: (uri) => {
        const read = this.readArtifact(sessionId, uri);
        return { text: read.text ?? '', hash: read.hash, truncated: Boolean(read.truncated) };
      },
      parseManifest: (value) => this.parseManifest(value),
    });
    this.indexSnapshots.remember(sessionId, index, verified, this.resolver);
    return index;
  }

  private readIndex(sessionId: string): InvestigationIndexDocument {
    const verified =
      this.verifiedIndexes.get(sessionId) ?? this.indexSnapshots.reuse(sessionId) ?? this.verifyIndex(sessionId);
    if (this.lockedSessions.has(sessionId)) this.verifiedIndexes.set(sessionId, verified);
    return verified;
  }

  private readIndexSnapshot(sessionId: string): InvestigationIndexDocument {
    try {
      const read = this.readArtifact(sessionId, INDEX_URI);
      if (read.truncated) {
        throw new InvestigationError('INVESTIGATION_INDEX_CORRUPT', 'investigation index read was truncated');
      }
      try {
        return InvestigationIndexDocumentSchema.parse(JSON.parse(read.text ?? ''));
      } catch (error) {
        if (error instanceof InvestigationError) throw error;
        throw new InvestigationError('INVESTIGATION_INDEX_CORRUPT', 'investigation index is corrupt');
      }
    } catch (error) {
      if (error instanceof InvestigationError) throw error;
      if (error instanceof SessionArtifactError && error.code === 'ARTIFACT_NOT_FOUND') {
        if (this.hasSiblingInvestigationFiles(sessionId)) {
          throw new InvestigationError('INVESTIGATION_INDEX_MISSING', 'investigation index is missing');
        }
        if (this.hasTxnResidue(sessionId)) {
          throw new InvestigationError('INVESTIGATION_DEGRADED', 'partial investigation transaction is visible');
        }
        return emptyIndex();
      }
      throw new InvestigationError(
        'INVESTIGATION_INDEX_CORRUPT',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private hasSiblingInvestigationFiles(sessionId: string): boolean {
    try {
      const resolved = this.resolver.resolve(sessionId, INDEX_URI);
      const root = path.dirname(resolved.absolutePath);
      return directoryHasJson(path.join(root, 'records')) || directoryHasJson(path.join(root, 'manifests'));
    } catch {
      return false;
    }
  }

  private hasTxnResidue(sessionId: string): boolean {
    try {
      return hasInvestigationTxnResidue(this.resolver.resolve(sessionId, INDEX_URI).sessionPath);
    } catch {
      return false;
    }
  }

  private assertUniqueIds(
    sessionId: string,
    input: {
      artifactId: string;
      kind: InvestigationArtifactKind;
      record: InvestigationRecord;
      supersedes?: string;
    },
  ): void {
    if (input.supersedes && !this.findIndexEntry(sessionId, input.supersedes)) {
      throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `supersedes ${input.supersedes}`);
    }
    const index = this.readIndex(sessionId);
    if (index.artifacts.some((entry) => entry.artifactId === input.artifactId)) {
      throw new InvestigationError('INVESTIGATION_DUPLICATE_ID', `artifactId ${input.artifactId} already exists`);
    }
    const incoming = collectRecordKeys(input.kind, input.record);
    const incomingSet = new Set<string>();
    for (const key of incoming) {
      const token = recordKeyToken(key);
      if (incomingSet.has(token)) {
        throw new InvestigationError(
          'INVESTIGATION_DUPLICATE_ID',
          `record id ${key.id} is repeated inside the write payload`,
        );
      }
      incomingSet.add(token);
    }
    const reuseChain = collectSupersedeChain(index.artifacts, input.supersedes);
    for (const entry of graphEntries(index.artifacts)) {
      if (reuseChain.has(entry.artifactId)) continue;
      const existing = collectRecordKeys(entry.kind, this.recordReader(sessionId).readRecordBody(entry));
      const clash = existing.find((key) => incomingSet.has(recordKeyToken(key)));
      if (clash) {
        const claimSetHint =
          input.kind === 'claim_set' && clash.space === 'claim'
            ? '; ClaimSet.items define new Claims and cannot repeat IDs from previously written Claims; cite existing Claims in supports/contradicts or use new item IDs'
            : '';
        throw new InvestigationError(
          'INVESTIGATION_DUPLICATE_ID',
          `record id ${clash.id} already exists in ${entry.kind} ${entry.artifactId} (status ${entry.status}); write the revision with supersedes ${entry.artifactId}${claimSetHint}`,
          { details: { recordId: clash.id, kind: entry.kind, artifactId: entry.artifactId, status: entry.status } },
        );
      }
    }
  }

  private commitMutations(sessionId: string, mutations: InvestigationTxnMutation[]): void {
    this.verifiedIndexes.delete(sessionId);
    this.indexSnapshots.forget(sessionId);
    try {
      commitInvestigationTxn(sessionId, mutations, this.txnIo(), {
        onPersistBoundary: this.onPersistBoundary,
      });
    } catch (error) {
      throw error instanceof InvestigationError ? error : toInvestigationError(error);
    }
  }
  private recoverStore(sessionId: string): void {
    recoverInvestigationTxn(sessionId, this.txnIo());
  }
  private txnIo(): InvestigationTxnIo {
    return {
      resolve: (id, uri) => this.resolver.resolve(id, uri),
      write: (id, uri, text) => this.resolver.write(id, uri, text, { mimeType: 'application/json' }),
    };
  }
  private withSessionLock<T>(sessionId: string, operation: () => T): T {
    if (this.lockedSessions.has(sessionId)) return operation();
    const sessionPath = this.resolver.resolve(sessionId, INDEX_URI).sessionPath;
    return withInvestigationTxnLock(
      sessionPath,
      () => {
        this.lockedSessions.add(sessionId);
        try {
          this.recoverStore(sessionId);
          return operation();
        } finally {
          this.verifiedIndexes.delete(sessionId);
          this.lockedSessions.delete(sessionId);
        }
      },
      { maxAttempts: this.lockMaxAttempts },
    );
  }

  private parseManifest(value: unknown): InvestigationArtifactManifest {
    try {
      return InvestigationArtifactManifestSchema.parse(value);
    } catch (error) {
      throw toInvestigationError(error);
    }
  }

  private readJson(sessionId: string, uri: string): unknown {
    const read = this.readArtifact(sessionId, uri);
    try {
      return JSON.parse(read.text ?? '{}');
    } catch (error) {
      throw toInvestigationError(error);
    }
  }

  private readArtifact(sessionId: string, uri: string, options?: { expectedHash?: string }) {
    try {
      return readCompleteInvestigationArtifact(this.resolver, sessionId, uri, options);
    } catch (error) {
      if (error instanceof SessionArtifactError) throw error;
      throw toInvestigationError(error);
    }
  }

  private assertSession(sessionId: string | null | undefined): asserts sessionId is string {
    if (!sessionId?.trim()) {
      throw new InvestigationError('INVESTIGATION_SESSION_DENIED', 'an owning session is required.');
    }
  }
}

export const investigationArtifactService = new InvestigationArtifactService();
