import { useElectronApi } from '../../hooks/useElectronApi';
import { useAsyncValue } from '../../lib/useAsyncValue';
import { readInvestigationArtifact } from '../../services/investigationArtifacts';
import { useWorkflowStore } from '../../stores/workflowStore';
import { resultCardModel, type ResultCardModel } from './resultCardModel';
import type { InvestigationReadRequest } from '@shared/types/renderdocInvestigation';

export type ResultCardState = { status: 'loading' } | { status: 'card'; model: ResultCardModel } | { status: 'chip' };

const CACHE_LIMIT = 64;
interface CachedCard {
  /** The session's newest visual report when the card was read; a newer one may lay this report out. */
  revision: string;
  model: ResultCardModel;
}
/**
 * Cards read once per record version and keep the answer across remounts: a virtualized transcript remounts rows as
 * they scroll back into view, and a card that started from loading again would flash its skeleton each time. Only a
 * card is kept; a version that reads as a chip is asked again on its next mount.
 */
const cards = new Map<string, CachedCard>();

const remember = (version: string, card: CachedCard) => {
  cards.delete(version);
  cards.set(version, card);
  if (cards.size > CACHE_LIMIT) cards.delete(cards.keys().next().value!);
};

/**
 * The session's newest visual report version, as the right rail's projection lists records newest first. When the
 * Agent writes one, cards of that session read again and pick it up.
 */
function useVisualReportRevision(sessionId: string): string {
  return useWorkflowStore((state) => {
    const presentation = state.tracePresentation;
    if (presentation?.sessionId !== sessionId) return '';
    const row = presentation.rightPanel.artifacts.rows.find((entry) => entry.kind === 'visual_report');
    return row ? `${row.artifactId}|${row.contentHash}` : '';
  });
}

const LOADING: ResultCardState = { status: 'loading' };
const CHIP: ResultCardState = { status: 'chip' };

/**
 * The card a report version reads as, from main's read of it; a read that fails or finds another kind is a chip. While
 * a newer visual report re-reads a card, the card it had stays.
 */
export function useInvestigationResultCard(request: InvestigationReadRequest): ResultCardState {
  const api = useElectronApi();
  const revision = useVisualReportRevision(request.sessionId);
  const version = [request.sessionId, request.artifactId, request.expectedHash].join('|');
  const cached = cards.get(version);
  const fresh = cached?.revision === revision ? cached.model : null;
  const read = useAsyncValue(fresh ? null : `${version}|${revision}`, async () => {
    const model = resultCardModel(await readInvestigationArtifact(api, request));
    if (model) remember(version, { revision, model });
    return model;
  });
  if (fresh) return { status: 'card', model: fresh };
  if (read.status === 'ready') return read.value ? { status: 'card', model: read.value } : CHIP;
  if (read.status === 'loading' && cached) return { status: 'card', model: cached.model };
  return read.status === 'error' ? CHIP : LOADING;
}
