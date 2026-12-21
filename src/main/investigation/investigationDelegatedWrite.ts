import {
  FOREIGN_RECORD_ADVICE,
  delegatedArtifactReferences,
  delegatedOutputs,
  delegatedWriteDenied,
  mayWriteDelegatedArtifact,
  resolveDelegatedArtifactRead,
} from '../sessions/artifacts/DelegatedArtifactAccess';
import { InvestigationError, toInvestigationError } from './investigationErrors';
import type { ChallengeRecord, ExperimentRecord, ExperimentStatus } from '@shared/types/renderdocInvestigation';
import type {
  InvestigationIndexEntry,
  InvestigationReadResult,
  InvestigationWriteInput,
  InvestigationWriteResult,
} from './InvestigationArtifactService';
import type { InvestigationArtifactService } from './InvestigationArtifactService';
import type { InvestigationSnapshot } from './InvestigationSnapshot';
import type { DelegateLimits, RequestedWrite } from './investigationWritePreparation';

/** The statuses that close an Experiment design; the runner that signed it chooses among them. */
const CLOSING_EXPERIMENT_STATUSES: readonly ExperimentStatus[] = ['recorded', 'rolled_back', 'failed', 'aborted'];

/**
 * A delegated child replaces no parent record, except two. One: the runner that signed an experiment closes the design its
 * parent wrote for it, under the same experimentId, in any terminal status. Its five receipts are checked when the
 * record is written.
 */
function settlesParentDesign(previous: InvestigationReadResult, input: InvestigationWriteInput): boolean {
  if (previous.manifest.kind !== 'experiment' || input.kind !== 'experiment') return false;
  const design = previous.record as ExperimentRecord;
  const closing = (input.record ?? {}) as { experimentId?: unknown; status?: unknown };
  return (
    (design.status === 'designed' || design.status === 'running') &&
    closing.experimentId === design.experimentId &&
    CLOSING_EXPERIMENT_STATUSES.some((status) => status === closing.status)
  );
}

/**
 * The other exception: a review settles any open Challenge its grant contains (delivered by the evidence closure, not
 * only the ones the delegation named) by writing the same challengeId as resolved or wont_fix. The host supersedes the
 * current open version and keeps what the Challenge disputes, so the closing write cannot reword the record it closes.
 */
export function settleDelegatedChallenge(
  snapshot: InvestigationSnapshot,
  sessionId: string,
  input: RequestedWrite,
): RequestedWrite | null {
  if (input.kind !== 'challenge') return null;
  const closing = (input.record ?? {}) as Partial<Record<keyof ChallengeRecord, unknown>>;
  if ((closing.status !== 'resolved' && closing.status !== 'wont_fix') || typeof closing.challengeId !== 'string')
    return null;
  const entry = snapshot.currentRecordVersion('challenge', closing.challengeId);
  if (!entry) return null;
  const open = snapshot.record(entry.artifactId);
  const disputed = open.record as ChallengeRecord;
  const granted = delegatedArtifactReferences(sessionId)?.some((ref) => ref.uri === open.contentUri) === true;
  if (disputed.status !== 'open' || !granted) return null;
  const { challengeId, targetRef, challengeKind, statement, requiredFollowUp } = disputed;
  return {
    ...input,
    supersedes: entry.artifactId,
    artifactId: undefined,
    record: { ...closing, challengeId, targetRef, challengeKind, statement, requiredFollowUp, impact: undefined },
  };
}

export const SETTLED_CHALLENGE_NOTE =
  '\nsettled\tthe delegated open Challenge, keeping its target, kind, statement and follow-up';

/**
 * What a delegated child may do in the owner's investigation: only the kinds its profile declares, citing only records
 * it was granted, replacing only what it wrote (or inherited from its Task's earlier runs), apart from the two
 * settlements above. `settled` marks the Challenge settlement already applied to the write.
 */
export function delegateLimits(snapshot: InvestigationSnapshot, sessionId: string, settled: boolean): DelegateLimits {
  const granted = new Set((delegatedArtifactReferences(sessionId) ?? []).map((ref) => ref.uri));
  return {
    mayRevise: (head, input) =>
      settled ||
      mayWriteDelegatedArtifact(sessionId, head.contentUri) ||
      settlesParentDesign(snapshot.record(head.artifactId), input),
    refusal: () => delegatedWriteDenied(),
    mayCite: (entry) => granted.has(entry.contentUri),
  };
}

/** Every source a delegated write cites is one its delegation granted. */
export function admitDelegatedSources(
  snapshot: InvestigationSnapshot,
  sessionId: string,
  input: InvestigationWriteInput,
): void {
  for (const ref of input.sourceRefs ?? []) {
    const source = snapshot.record(ref.artifactId, ref.expectedHash);
    resolveDelegatedArtifactRead(sessionId, source.contentUri, source.contentHash);
  }
}

/**
 * The version a delegated child reads when it names a record by its id: the current one when its delegation granted
 * it, else the newest version the delegation granted. An artifactId names one version exactly.
 */
export function grantedVersion(
  snapshot: InvestigationSnapshot,
  sessionId: string,
  ref: string,
  expectedHash?: string,
): InvestigationIndexEntry {
  const current = snapshot.resolveRecordRef(ref, expectedHash);
  const granted = new Set((delegatedArtifactReferences(sessionId) ?? []).map((item) => item.uri));
  if (current.artifactId === ref || current.contentUri === ref || granted.has(current.contentUri)) return current;
  return (
    snapshot.recordVersions(current.kind, current.recordKey).findLast((entry) => granted.has(entry.contentUri)) ??
    current
  );
}

/**
 * A delegated child that reuses a record id held by a record it did not write cannot revise it, so the duplicate-id
 * refusal says what it can do instead. A clash with its own record names that record, as for any writer.
 */
export async function writeAsDelegate(
  service: InvestigationArtifactService,
  owner: string,
  sessionId: string,
  prepare: (snapshot: InvestigationSnapshot) => InvestigationWriteInput,
): Promise<InvestigationWriteResult> {
  let snapshot: InvestigationSnapshot | undefined;
  try {
    return await service.writeRecord(owner, (current) => prepare((snapshot = current)));
  } catch (error) {
    const mapped = toInvestigationError(error);
    const clash = mapped.details;
    if (mapped.code !== 'INVESTIGATION_DUPLICATE_ID' || typeof clash?.artifactId !== 'string') throw mapped;
    const holder = snapshot?.indexEntry(clash.artifactId);
    if (!holder || delegatedOutputs(sessionId).includes(holder.contentUri)) throw mapped;
    throw new InvestigationError(
      'INVESTIGATION_DUPLICATE_ID',
      `record id ${String(clash.recordId)} already exists in ${holder.kind} ${holder.artifactId} (status ${holder.status}). ${FOREIGN_RECORD_ADVICE}`,
      { details: clash },
    );
  }
}
