import { useElectronApi } from '../../hooks/useElectronApi';
import { useAsyncValue } from '../../lib/useAsyncValue';
import { readInvestigationArtifact } from '../../services/investigationArtifacts';
import { resultCardModel, type ResultCardModel } from './resultCardModel';
import type { InvestigationReadRequest } from '@shared/types/renderdocInvestigation';

export type ResultCardState = { status: 'loading' } | { status: 'card'; model: ResultCardModel } | { status: 'chip' };

const CACHE_LIMIT = 64;
/**
 * Cards read once per record version and keep the answer across remounts: a virtualized transcript remounts rows as
 * they scroll back into view, and a card that started from loading again would flash its skeleton each time. Only a
 * card is kept; a version that reads as a chip is asked again on its next mount.
 */
const cards = new Map<string, ResultCardModel>();

const remember = (key: string, model: ResultCardModel) => {
  cards.delete(key);
  cards.set(key, model);
  if (cards.size > CACHE_LIMIT) cards.delete(cards.keys().next().value!);
};

const LOADING: ResultCardState = { status: 'loading' };
const CHIP: ResultCardState = { status: 'chip' };

/** The card a report version reads as, from main's read of it; a read that fails or finds another kind is a chip. */
export function useInvestigationResultCard(request: InvestigationReadRequest): ResultCardState {
  const api = useElectronApi();
  const key = [request.sessionId, request.artifactId, request.expectedHash].join('|');
  const cached = cards.get(key);
  const read = useAsyncValue(cached ? null : key, async () => {
    const model = resultCardModel(await readInvestigationArtifact(api, request));
    if (model) remember(key, model);
    return model;
  });
  if (cached) return { status: 'card', model: cached };
  if (read.status === 'ready') return read.value ? { status: 'card', model: read.value } : CHIP;
  return read.status === 'error' ? CHIP : LOADING;
}
