import { generateEventId } from '@shared/utils/id';
import { missingImageReceipts } from '../sessions/artifacts/ToolReceiptImages';
import { assertClaimCitations, claimsOf } from './claimCitations';
import { assertVisualValidationReceipted } from './experimentVisualValidation';
import {
  collectStalePropagation,
  collectSupersededWorldStateDependents,
  collectSupersede,
  retiredRecordKeysForReplacement,
  upsertIndexEntry,
  withPendingInvestigationMutations,
} from './investigationArtifactMutations';
import {
  rejectOpaqueWriteInput,
  requireCanonicalWriteMission,
  type InvestigationWriteInput,
  type InvestigationWriteResult,
} from './investigationArtifactWrite';
import { InvestigationError } from './investigationErrors';
import { formatInvestigationContentHash, serializeInvestigationJson, sha256Prefixed } from './investigationHash';
import {
  assertReadyObservedEvidence,
  assertReportContractPresent,
  type InvestigationLookup,
} from './investigationInvariants';
import { requireInvestigationKind } from './investigationKindRegistry';
import { assertReadySourcesUnchanged } from './investigationReadIntegrity';
import {
  collectRecordKeys,
  collectSupersedeChain,
  contentUriFor,
  graphEntries,
  INDEX_URI,
  manifestUriFor,
  recordKeyOf,
  recordKeyToken,
} from './investigationRecordKeys';
import { parseInvestigationRecord } from './investigationRecordSchemas';
import { parseManifest, type InvestigationSnapshot, type InvestigationSnapshotHost } from './InvestigationSnapshot';
import { assertVisualReportWrite } from './surface/visualReportWriteCheck';
import type { InvestigationTxnMutation } from './investigationTxn';
import type { VisualReportRecord } from '@shared/types/investigationVisualReport';
import type {
  EvidenceRecord,
  ExperimentRecord,
  InvestigationArtifactKind,
  InvestigationArtifactManifest,
  InvestigationRecord,
  InvestigationReport,
  WorldState,
} from '@shared/types/renderdocInvestigation';
import type { SurfaceEchoLine } from '@shared/types/surfaceSpec';
import type { SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';

/** Judges one write against the store as `snapshot` holds it and returns the files it changes; nothing is written here. */
export function planInvestigationWrite(
  snapshot: InvestigationSnapshot,
  host: InvestigationSnapshotHost,
  input: InvestigationWriteInput,
  now: Date,
): { mutations: InvestigationTxnMutation[]; result: InvestigationWriteResult } {
  const { sessionId } = snapshot;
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
  if (kindEntry.kind === 'evidence') parsed = withImageReceipts(host.resolver, sessionId, parsed as EvidenceRecord);
  const lookup = snapshot.storedLookup();
  const mission = requireCanonicalWriteMission(kindEntry.kind, input.mission, parsed);
  host.recordChecks.assertRecordInvariants(sessionId, kindEntry.kind, parsed, lookup, mission);
  if (input.status === 'ready') assertReadyObservedEvidence(kindEntry.kind, parsed, lookup);
  if (kindEntry.kind === 'experiment') {
    snapshot.assertExecutionEvidence(parsed as ExperimentRecord);
    assertVisualValidationReceipted(host.resolver, sessionId, parsed as ExperimentRecord);
  }
  if (kindEntry.kind === 'report' && input.status === 'ready') {
    for (const id of (parsed as InvestigationReport).experimentIds) {
      const experiment = lookup.getExperiment(id);
      if (experiment) snapshot.assertExecutionEvidence(experiment);
    }
  }
  const echo =
    kindEntry.kind === 'visual_report'
      ? visualReportEcho(snapshot, host, parsed as VisualReportRecord, input, lookup)
      : assertClaimCitations(host.resolver, sessionId, claimsOf(kindEntry.kind, parsed), lookup);
  const artifactId = input.artifactId?.trim() || generateEventId('invart');
  const supersedes = input.supersedes?.trim() || undefined;
  assertUniqueIds(snapshot, { artifactId, kind: kindEntry.kind, record: parsed, supersedes });
  const contentUri = contentUriFor(artifactId);
  const contentText = serializeInvestigationJson(parsed);
  const contentHash = sha256Prefixed(contentText);
  const requestedReady = input.status === 'ready';
  if (kindEntry.kind === 'report' && requestedReady) {
    assertReportContractPresent(parsed as InvestigationReport, lookup, { mission });
  }
  const sourceRefs = input.sourceRefs ?? [];
  const worldStateId = host.recordChecks.resolveBoundWorldStateId(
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
    createdAt: input.createdAt ?? now.toISOString(),
  };
  if (requestedReady) {
    snapshot.assertReady(manifest, contentText, lookup);
  } else {
    parseManifest(manifest);
  }
  const mutations: InvestigationTxnMutation[] = [];
  const mutationReader = withPendingInvestigationMutations(snapshot.reader, mutations);
  let workingIndex = snapshot.index;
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
  const result: InvestigationWriteResult = {
    manifest,
    contentUri,
    contentHash: manifest.contentHash,
    record: parsed,
    supersededArtifactId,
    ...(echo.length ? { echo } : {}),
  };
  return { mutations, result };
}

/**
 * Evidence that cites a tool image without the tool result that produced it also cites that result, which the
 * owner's receipts name; an image no receipt lists is left for the record checks to refuse.
 */
function withImageReceipts(
  resolver: SessionArtifactResolver,
  sessionId: string,
  evidence: EvidenceRecord,
): EvidenceRecord {
  const receipts = missingImageReceipts(
    resolver,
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

/** Checks a visual report write and returns what its bindings resolved to. */
function visualReportEcho(
  snapshot: InvestigationSnapshot,
  host: InvestigationSnapshotHost,
  record: VisualReportRecord,
  input: InvestigationWriteInput,
  lookup: InvestigationLookup,
): SurfaceEchoLine[] {
  return assertVisualReportWrite(
    {
      sessionId: snapshot.sessionId,
      sources: {
        resolver: host.resolver,
        receipts: host.receiptStore,
        currentEvidence: () => snapshot.currentEvidence(),
      },
      lookup,
      findEntry: (artifactId) => snapshot.indexEntry(artifactId) ?? undefined,
      readReport: (entry) => snapshot.reader.readRecordBodyOf(entry, 'InvestigationReport'),
    },
    { record, status: input.status ?? 'draft', sourceRefs: input.sourceRefs ?? [] },
  );
}

function assertUniqueIds(
  snapshot: InvestigationSnapshot,
  input: {
    artifactId: string;
    kind: InvestigationArtifactKind;
    record: InvestigationRecord;
    supersedes?: string;
  },
): void {
  if (input.supersedes && !snapshot.indexEntry(input.supersedes)) {
    throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `supersedes ${input.supersedes}`);
  }
  const { index } = snapshot;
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
    const existing = collectRecordKeys(entry.kind, snapshot.reader.readRecordBody(entry));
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
