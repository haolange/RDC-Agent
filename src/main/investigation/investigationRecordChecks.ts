import { isToolImageUri } from '@shared/types/sessionArtifact';
import {
  type ChallengeRecord,
  type ClaimRecord,
  type ClaimSet,
  type EvidencePack,
  type EvidenceRecord,
  type ExperimentRecord,
  type InvestigationArtifactKind,
  type InvestigationContentRef,
  type InvestigationMission,
  type InvestigationRecord,
  type InvestigationReport,
  type KnowledgeProposal,
} from '@shared/types/renderdocInvestigation';
import { FileIdentityMemo, type CheckedFile } from '../runtime/fileIdentityMemo';
import { SessionArtifactError } from '../sessions/artifacts/sessionArtifactContract';
import { assertImageRefsReceipted, warmToolReceiptImageRefs } from '../sessions/artifacts/ToolReceiptImages';
import { experimentWorldStateIds, isCausalOrCounterfactualClaim } from './investigationInvariants';
import { InvestigationError } from './investigationErrors';
import { eachAtOnce } from './investigationFiles';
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
import type { SessionArtifactLoad, SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';

const contentKey = (sessionId: string, uri: string, expected: string) => `${sessionId}\n${uri}\n${expected}`;

const checkedType = ({ absolutePath, identity, mimeType }: SessionArtifactLoad): CheckedFile<string> => ({
  filePath: absolutePath,
  identity,
  value: mimeType,
});

/** The raw artifacts a record cites by hash, one list per Evidence or proposal item. */
function citedArtifacts(record: InvestigationRecord): InvestigationContentRef[][] {
  const items = 'artifactRefs' in record ? [record] : 'items' in record ? record.items : [];
  return items.flatMap((item) =>
    'artifactRefs' in item ? [item.artifactRefs] : 'sourceRefs' in item ? [item.sourceRefs] : [],
  );
}

/**
 * InvestigationRecordChecks — semantic invariants of one Investigation record against the session's
 * records and the raw artifacts it cites: evidence sources and content refs, RDC isolation and stale
 * evidence, and the WorldState a record binds to.
 */
export class InvestigationRecordChecks {
  /** Content references already matched to their hash, kept while the file keeps its identity. */
  private readonly contentChecks = new FileIdentityMemo<string>();

  constructor(private readonly resolver: SessionArtifactResolver) {}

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

  /**
   * Checks the raw artifacts stored records cite off the event loop, each once, so the records' invariants are then
   * judged from memory. True when one of them is not what it was at the last check.
   */
  async warm(sessionId: string, records: readonly InvestigationRecord[]): Promise<boolean> {
    const cited = new Map<string, { uri: string; expected: string }>();
    const receipts = new Set<string>();
    for (const refs of records.flatMap(citedArtifacts)) {
      for (const { uri, expectedHash } of refs) {
        const expected = expectedHash.replace(/^sha256:/i, '');
        cited.set(contentKey(sessionId, uri, expected), { uri, expected });
      }
      if (refs.some(({ uri }) => isToolImageUri(uri))) for (const { uri } of refs) receipts.add(uri);
    }
    const changed: string[] = [];
    await eachAtOnce([...cited], async ([key, { uri, expected }]) => {
      const moved = await this.contentChecks.warm(key, async () =>
        checkedType(await this.resolver.load(sessionId, uri, { expectedHash: expected })),
      );
      if (moved) changed.push(uri);
    });
    await eachAtOnce([...receipts], (uri) => warmToolReceiptImageRefs(this.resolver, sessionId, uri));
    return changed.length > 0;
  }

  assertContentRef(sessionId: string, uri: string, expectedHash: string): string {
    const expected = expectedHash.replace(/^sha256:/i, '');
    try {
      return this.contentChecks.get(contentKey(sessionId, uri, expected), () =>
        checkedType(this.resolver.loadSync(sessionId, uri, { expectedHash: expected })),
      );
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
      this.resolver,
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
