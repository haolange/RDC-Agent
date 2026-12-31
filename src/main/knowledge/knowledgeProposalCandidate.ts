import {
  bareInvestigationHash,
  investigationRecordLink,
  type KnowledgeProposal,
  type KnowledgeProposalItem,
} from '@shared/types/renderdocInvestigation';
import { InvestigationError } from '../investigation/investigationErrors';
import { captureKeysOf } from './captureKeys';
import type { InvestigationSnapshot } from '../investigation/InvestigationSnapshot';
import type { SessionArtifactLoad, SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';
import type { KnowledgeCardRecord } from '@shared/types/knowledge';

/** What turning a proposal into Candidates reads: the proposal, its sources and the current versions of its cards. */
export interface ProposalCandidateSources {
  investigation: { snapshot(sessionId: string): Promise<Pick<InvestigationSnapshot, 'record' | 'currentEvidence'>> };
  artifacts: Pick<SessionArtifactResolver, 'load'>;
  cardVersions(cardIds: readonly string[]): Promise<Map<string, string | null>>;
}

export interface ProposalRef {
  artifactId: string;
  expectedHash: string;
  /** 1-based item numbers; every item when omitted. */
  items?: number[];
}

/** One chosen item: the card main builds from it, or why it no longer holds as the proposal stated it. */
export type ProposalItemOutcome =
  | {
      number: number;
      title: string;
      card: Pick<
        KnowledgeCardRecord,
        'type' | 'title' | 'scope' | 'relations' | 'body' | 'shaderFingerprints' | 'passNames'
      >;
    }
  | { number: number; title: string; gap: string };

async function readSources(
  sources: ProposalCandidateSources,
  sessionId: string,
  item: KnowledgeProposalItem,
): Promise<{ gap: string } | { loaded: SessionArtifactLoad[] }> {
  const loaded: SessionArtifactLoad[] = [];
  for (const ref of item.sourceRefs) {
    try {
      const expectedHash = bareInvestigationHash(ref.expectedHash);
      loaded.push(await sources.artifacts.load(sessionId, ref.uri, { expectedHash }));
    } catch {
      return { gap: `source ${ref.uri} no longer reads at the version the proposal cites` };
    }
  }
  return { loaded };
}

function cardGap(item: KnowledgeProposalItem, versions: Map<string, string | null>): string | null {
  for (const related of item.relatedCards) {
    const current = versions.get(related.cardId);
    if (current === null || current === undefined) return `related card ${related.cardId} is no longer in Knowledge`;
    if (current !== bareInvestigationHash(related.contentHash))
      return `related card ${related.cardId} changed since the proposal compared it`;
  }
  return null;
}

/** What the proposed card does to the library, in words a reviewer reads; the related cards travel in `relations`. */
const PROPOSED_ACTION: Record<KnowledgeProposalItem['action'], string> = {
  add: 'New card',
  extend: 'Extends an existing card',
  narrow: "Narrows an existing card's scope",
  correct: 'Corrects an existing card',
  merge: 'Merges existing cards',
  conflict: 'Conflicts with an existing card',
  retire: 'Retires an existing card',
};

const linkText = (text: string) => text.replace(/[[\]]/g, '\\$&');

/**
 * The card body: the item's own text, then why and how far it holds, the path that failed and where it comes from.
 * Provenance links keep their versioned target while the reader shows only their words.
 */
function proposalCardBody(item: KnowledgeProposalItem, proposal: { title: string; link: string }): string {
  const negative = item.negative
    ? [
        '## Failed Path',
        `- **When**: ${item.negative.when}`,
        `- **What Failed**: ${item.negative.whatFailed}`,
        `- **Why**: ${item.negative.why}`,
        `- **Evidence**: ${item.negative.evidence}`,
        `- **Do Not Retry Unless**: ${item.negative.doNotRetryUnless}`,
        '',
      ]
    : [];
  return [
    item.body,
    '',
    '## Rationale',
    item.rationale,
    '',
    '## Verification',
    `${item.verification.level}: ${item.verification.note}`,
    '',
    ...negative,
    '## Provenance',
    `- ${PROPOSED_ACTION[item.action]}`,
    `- Proposal: [${linkText(proposal.title)}](${proposal.link})`,
    ...item.sourceRefs.map(
      (ref, index) =>
        `- [Source ${index + 1}](${investigationRecordLink(ref.uri, `sha256:${bareInvestigationHash(ref.expectedHash)}`)})`,
    ),
  ].join('\n');
}

/**
 * The chosen items of a knowledge proposal as Candidate cards, built from the record itself. An item whose source no
 * longer reads at the cited version, or whose related card changed since it was compared, is returned with that gap
 * instead of a card; a proposal that cannot be read at the given version, or an item number it does not have, fails
 * the whole request.
 */
export async function proposalCandidates(
  sources: ProposalCandidateSources,
  sessionId: string,
  ref: ProposalRef,
): Promise<ProposalItemOutcome[]> {
  const snapshot = await sources.investigation.snapshot(sessionId);
  const read = snapshot.record(ref.artifactId, ref.expectedHash);
  if (read.manifest.kind !== 'knowledge_proposal')
    throw new InvestigationError('INVESTIGATION_SCHEMA_INVALID', `${ref.artifactId} is a ${read.manifest.kind}`);
  const { items } = read.record as KnowledgeProposal;
  const numbers = ref.items?.length ? [...new Set(ref.items)] : items.map((_item, index) => index + 1);
  const missing = numbers.filter((number) => !Number.isInteger(number) || number < 1 || number > items.length);
  if (missing.length)
    throw new InvestigationError(
      'INVESTIGATION_SCHEMA_INVALID',
      `item ${missing.join(', ')} is not in the proposal (items 1-${items.length})`,
    );
  const chosen = numbers.map((number) => ({ number, item: items[number - 1]! }));
  const versions = await sources.cardVersions(chosen.flatMap(({ item }) => item.relatedCards.map((c) => c.cardId)));
  const proposal = { title: read.manifest.title, link: investigationRecordLink(read.contentUri, read.contentHash) };
  const outcomes: ProposalItemOutcome[] = [];
  for (const { number, item } of chosen) {
    const read = await readSources(sources, sessionId, item);
    const gap = 'gap' in read ? read.gap : cardGap(item, versions);
    if ('gap' in read || gap) {
      outcomes.push({ number, title: item.title, gap: gap! });
      continue;
    }
    const keys = await captureKeysOf(sources.artifacts, sessionId, read.loaded, () => snapshot.currentEvidence());
    outcomes.push({
      number,
      title: item.title,
      card: {
        type: item.type,
        title: item.title,
        scope: item.scope,
        relations: item.relatedCards.map((card) => ({ kind: card.relation, targetCardId: card.cardId })),
        body: proposalCardBody(item, proposal),
        ...(keys.shaderFingerprints.length ? { shaderFingerprints: keys.shaderFingerprints } : {}),
        ...(keys.passNames.length ? { passNames: keys.passNames } : {}),
      },
    });
  }
  return outcomes;
}
