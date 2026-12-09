import { useElectronApi } from '../../hooks/useElectronApi';
import { useAsyncValue } from '../../lib/useAsyncValue';
import { readInvestigationArtifact } from '../../services/investigationArtifacts';
import { useWorkflowStore } from '../../stores/workflowStore';
import { resultCardModel, type ResultCardModel } from './resultCardModel';
import { reportVersionKey, visualReportRevision } from './visualReportRevision';
import type { InvestigationReadRequest } from '@shared/types/renderdocInvestigation';

export type ResultCardState = { status: 'loading' } | { status: 'card'; model: ResultCardModel } | { status: 'chip' };

const CACHE_LIMIT = 64;
interface CachedCard {
  /** The ready visual reports bound to this exact report version. */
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

const LOADING: ResultCardState = { status: 'loading' };
const CHIP: ResultCardState = { status: 'chip' };

/**
 * The card a report version reads as, from main's read of it; a read that fails or finds another kind is a chip. While
 * a newer visual report re-reads a card, the card it had stays.
 */
export function useInvestigationResultCard(request: InvestigationReadRequest): ResultCardState {
  const api = useElectronApi();
  const { sessionId, artifactId, expectedHash } = request;
  const reportVersion = reportVersionKey(artifactId, expectedHash);
  const revision = useWorkflowStore((state) => visualReportRevision(state, sessionId, reportVersion));
  const version = `${sessionId}|${reportVersion}`;
  const cached = cards.get(version);
  const fresh = cached?.revision === revision ? cached.model : null;
  const read = useAsyncValue(fresh ? null : `${version}|${revision}`, async (signal) => {
    const model = resultCardModel(await readInvestigationArtifact(api, request));
    if (!signal.aborted && revision === visualReportRevision(useWorkflowStore.getState(), sessionId, reportVersion)) {
      if (model) remember(version, { revision, model });
      else cards.delete(version);
    }
    return model;
  });
  if (fresh) return { status: 'card', model: fresh };
  if (read.status === 'ready') return read.value ? { status: 'card', model: read.value } : CHIP;
  if (read.status === 'loading' && cached) return { status: 'card', model: cached.model };
  return read.status === 'error' ? CHIP : LOADING;
}
