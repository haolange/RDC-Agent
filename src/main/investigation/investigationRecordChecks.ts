import {
  type ArtifactSourceRef,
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
  type KnowledgeProposal,
} from '@shared/types/renderdocInvestigation';
import { FileIdentityMemo } from '../runtime/fileIdentityMemo';
import { SessionArtifactError } from '../sessions/artifacts/sessionArtifactContract';
import { assertImageRefsReceipted } from '../sessions/artifacts/ToolReceiptImages';
import { experimentWorldStateIds, isCausalOrCounterfactualClaim } from './investigationInvariants';
import { InvestigationError } from './investigationErrors';
import { hashesEqual } from './investigationHash';
import {
  assertChallengeRecordRefs,
  assertCheckpointRecordRefs,
  assertClaimRecordRefs,
  assertMeasuredBaseline,
  assertEvidenceLinks,
  assertObservedToolEvidenceHasArtifact,
  assertOptimizerExperimentClose,
  assertReportRecordRefs,
  assertSCausal01,
  assertSClaim01,
  assertSState01,
  collectProjectedClaims,
  type InvestigationLookup,
} from './investigationInvariants';
import { inferWorldStateId, isWorldStateBoundKind } from './investigationRecordKeys';
import { worldStateBindError, worldStateResolvable } from './investigationArtifactWrite';
import type { InvestigationMutationReader } from './investigationArtifactMutations';
import type { InvestigationIndexDocument, InvestigationIndexEntry } from './investigationRecordKeys';
import type { RdcExecutionReceipts } from '../rdc/RdcExecutionReceipts';
import type { SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';

function sourceHashMismatch(artifactId: string, currentHash: string): InvestigationError {
  return new InvestigationError(
    'INVESTIGATION_HASH_MISMATCH',
    `source ${artifactId} hash mismatch: expectedHash is not the hash of that version (${currentHash}); omit expectedHash to cite it as it is`,
    { invariantId: 'S-CTX-01' },
  );
}

/** What record checks read from the owning service: the resolver, receipts and the verified index. */
export interface InvestigationRecordCheckHost {
  resolver: SessionArtifactResolver;
  receiptStore: RdcExecutionReceipts;
  findIndexEntry: (sessionId: string, artifactId: string) => InvestigationIndexEntry | undefined;
  readIndex: (sessionId: string) => InvestigationIndexDocument;
  recordReader: (sessionId: string) => InvestigationMutationReader;
}

/**
 * InvestigationRecordChecks — semantic invariants of one Investigation record against the session's
 * records: evidence sources and content refs, signed execution evidence, RDC isolation and stale
 * evidence, and the WorldState a record binds to.
 */
export class InvestigationRecordChecks {
  /** Content references already matched to their hash, kept while the file keeps its identity. */
  private readonly contentChecks = new FileIdentityMemo<string>();

  constructor(private readonly host: InvestigationRecordCheckHost) {}

  assertRecordInvariants(
    sessionId: string,
    kind: InvestigationArtifactKind,
    record: InvestigationRecord,
    lookup: InvestigationLookup,
    mission?: InvestigationMission,
  ): void {
    const claimSetItems = kind === 'claim_set' ? (record as ClaimSet).items : [];
    const recordLookup: InvestigationLookup =
      claimSetItems.length > 0
        ? {
            ...lookup,
            getClaim: (claimId) => claimSetItems.find((item) => item.claimId === claimId) ?? lookup.getClaim(claimId),
          }
        : lookup;
    if (kind === 'evidence') {
      this.assertEvidenceInvariants(sessionId, record as EvidenceRecord, lookup);
    }
    if (kind === 'evidence_pack') {
      for (const evidence of (record as EvidencePack).items) {
        this.assertEvidenceInvariants(sessionId, evidence, lookup);
      }
    }
    if (kind === 'claim') {
      assertClaimRecordRefs(record as ClaimRecord, lookup, { mission });
    }
    if (kind === 'claim_set') {
      for (const claim of (record as ClaimSet).items) {
        assertClaimRecordRefs(claim, recordLookup, { mission });
      }
    }
    if (kind === 'experiment') {
      const experiment = record as ExperimentRecord;
      if (!lookup.getClaim(experiment.hypothesisClaimId)) {
        throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `hypothesis ${experiment.hypothesisClaimId}`);
      }
      for (const worldStateId of experimentWorldStateIds(experiment)) {
        if (!lookup.getWorldState(worldStateId)) {
          throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `worldState ${worldStateId}`);
        }
      }
      for (const evidenceId of experiment.rollback.verifyEvidenceIds) {
        if (!lookup.getEvidence(evidenceId)) {
          throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `verify evidence ${evidenceId}`, {
            invariantId: 'S-RDC-01',
          });
        }
      }
      assertOptimizerExperimentClose(experiment, mission);
      if (mission === 'optimizer') assertMeasuredBaseline(experiment, lookup);
    }
    if (kind === 'challenge') {
      assertChallengeRecordRefs(record as ChallengeRecord, lookup);
    }
    if (kind === 'checkpoint') {
      assertCheckpointRecordRefs(
        record as {
          currentWorldStateId: string;
          completedExperiments: string[];
          criticalArtifactRefs: string[];
          established: string[];
          rejected: string[];
        },
        lookup,
      );
    }
    if (kind === 'report') {
      assertReportRecordRefs(record as InvestigationReport, lookup, { mission });
    }
    if (kind === 'knowledge_proposal') {
      for (const item of (record as KnowledgeProposal).items) {
        for (const ref of item.sourceRefs) this.assertContentRef(sessionId, ref.uri, ref.expectedHash);
      }
    }
    if (kind !== 'report') {
      for (const claim of collectProjectedClaims(record)) {
        assertSClaim01(claim, recordLookup);
        if (isCausalOrCounterfactualClaim(claim)) assertSCausal01(claim, recordLookup);
      }
    }
  }

  assertSourceRef(sessionId: string, source: ArtifactSourceRef): void {
    const entry = this.host.findIndexEntry(sessionId, source.artifactId);
    if (!entry) {
      throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `source artifact ${source.artifactId}`, {
        invariantId: 'S-CTX-01',
      });
    }
    try {
      const read = this.host.resolver.read(sessionId, entry.contentUri, {
        expectedHash: source.expectedHash.replace(/^sha256:/i, ''),
      });
      if (!hashesEqual(source.expectedHash, read.hash) || !hashesEqual(source.expectedHash, entry.contentHash)) {
        throw sourceHashMismatch(source.artifactId, entry.contentHash);
      }
    } catch (error) {
      if (error instanceof InvestigationError) throw error;
      if (error instanceof SessionArtifactError && error.code === 'ARTIFACT_HASH_MISMATCH')
        throw sourceHashMismatch(source.artifactId, entry.contentHash);
      const message = error instanceof SessionArtifactError || error instanceof Error ? error.message : String(error);
      throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', message, { invariantId: 'S-CTX-01' });
    }
  }

  assertContentRef(sessionId: string, uri: string, expectedHash: string): string {
    const expected = expectedHash.replace(/^sha256:/i, '');
    try {
      return this.contentChecks.get(`${sessionId}\n${uri}\n${expected}`, () => ({
        value: this.host.resolver.read(sessionId, uri, { expectedHash: expected }).mimeType,
        filePath: this.host.resolver.resolve(sessionId, uri).absolutePath,
      }));
    } catch (error) {
      if (error instanceof InvestigationError) throw error;
      if (error instanceof SessionArtifactError && error.code === 'ARTIFACT_HASH_MISMATCH') {
        throw new InvestigationError(
          'INVESTIGATION_HASH_MISMATCH',
          `content ${uri} hash mismatch. A SHA-256 has 64 hexadecimal digits. In the owning session, use artifact_read with the URI only (omit expectedHash and selectors) to inspect the current hash; compare it with the original source before correcting the reference. Do not silently substitute changed content.`,
          {
            invariantId: 'S-CTX-01',
          },
        );
      }
      const message = error instanceof SessionArtifactError || error instanceof Error ? error.message : String(error);
      throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', message, { invariantId: 'S-CTX-01' });
    }
  }

  private assertEvidenceInvariants(sessionId: string, evidence: EvidenceRecord, lookup: InvestigationLookup): void {
    assertSState01(evidence, lookup);
    assertObservedToolEvidenceHasArtifact(evidence);
    for (const ref of evidence.artifactRefs) {
      this.assertContentRef(sessionId, ref.uri, ref.expectedHash);
    }
    assertImageRefsReceipted(
      this.host.resolver,
      sessionId,
      evidence.artifactRefs.map((ref) => ref.uri),
    );
    assertEvidenceLinks(evidence, lookup);
  }

  resolveBoundWorldStateId(
    kind: InvestigationArtifactKind,
    record: InvestigationRecord,
    inputWorldStateId: string | undefined,
    lookup: InvestigationLookup,
    ready: boolean,
  ): string | undefined {
    const inferred = inferWorldStateId(kind, record);
    const provided = inputWorldStateId?.trim() || undefined;
    if (provided && inferred && provided !== inferred) {
      throw worldStateBindError(ready, `worldStateId ${provided} does not match record body ${inferred}`);
    }
    const bound = inferred ?? provided;
    if (isWorldStateBoundKind(kind)) {
      if (!bound) {
        throw worldStateBindError(ready, 'bound record requires worldStateId');
      }
      if (!worldStateResolvable(kind, record, bound, lookup)) {
        throw worldStateBindError(ready, `worldState ${bound} is not resolvable`);
      }
      return bound;
    }
    if (provided && !worldStateResolvable(kind, record, provided, lookup)) {
      throw worldStateBindError(ready, `worldState ${provided} is not resolvable`);
    }
    return bound;
  }
}
