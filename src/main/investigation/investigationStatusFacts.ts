/**
 * investigationStatusFacts — the two investigation counts an approved execution's request status reports: causal
 * conclusions no completed Verifier review has read in their current version, and open Challenges. They are counted
 * from the current records only when those records or the reviews change, so a request does not reread every body.
 */

import { hashesEqual } from './investigationHash';
import { isCausalOrCounterfactualClaim } from './investigationInvariants';
import { collectOpenInvestigationWork, type OpenInvestigationRecord } from './openInvestigationWork';
import type { InvestigationArtifactService } from './InvestigationArtifactService';
import type { InvestigationIndexEntry } from './investigationRecordKeys';
import type { ClaimRecord, ClaimSet } from '@shared/types/renderdocInvestigation';

/** The content each completed Verifier review read, as `{uri, hash}` pairs per review. */
export type VerifierReads = readonly (readonly { uri: string; hash: string }[])[];

export interface InvestigationStatusFacts {
  /** Current causal or counterfactual Claims (projections excluded) whose current version no Verifier review read. */
  unreviewedCausalClaims: number;
  openChallenges: number;
}

const COUNTED_KINDS: ReadonlySet<string> = new Set(['claim', 'claim_set', 'challenge']);

/** The current records the counts read: active Claims, ClaimSets and Challenges, as the index lists them. */
export function statusRecordEntries(entries: readonly InvestigationIndexEntry[]): InvestigationIndexEntry[] {
  return entries.filter(
    (entry) => COUNTED_KINDS.has(entry.kind) && (entry.status === 'ready' || entry.status === 'draft'),
  );
}

export function collectInvestigationStatusFacts(
  service: InvestigationArtifactService,
  sessionId: string,
  entries: readonly InvestigationIndexEntry[],
  reviews: VerifierReads,
): InvestigationStatusFacts {
  const reads = reviews.map((refs) => new Map(refs.map(({ uri, hash }) => [uri, hash])));
  const reviewed = (entry: InvestigationIndexEntry) =>
    reads.some((seen) => hashesEqual(seen.get(entry.contentUri) ?? '', entry.contentHash));
  const challenges: OpenInvestigationRecord[] = [];
  let unreviewedCausalClaims = 0;
  for (const entry of entries) {
    const { record } = service.readRecord(sessionId, entry.artifactId);
    if (entry.kind === 'challenge') {
      challenges.push({ kind: entry.kind, status: entry.status, createdAt: entry.createdAt, record });
      continue;
    }
    if (reviewed(entry)) continue;
    const claims = entry.kind === 'claim_set' ? (record as ClaimSet).items : [record as ClaimRecord];
    unreviewedCausalClaims += claims.filter(
      (claim) => !claim.projectionKind && isCausalOrCounterfactualClaim(claim),
    ).length;
  }
  const open = collectOpenInvestigationWork(challenges);
  return {
    unreviewedCausalClaims,
    openChallenges: open ? open.challenges.length + open.omittedChallenges : 0,
  };
}
