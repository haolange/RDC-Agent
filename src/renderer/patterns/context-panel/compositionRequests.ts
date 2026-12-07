import type { Translator } from '../../i18n/messages';
import type { ContextComposition, ContextNode, ContextRequestRef } from '@shared/types/contextComposition';
import type { UsageReport } from '@shared/types/usageReport';

/** A stored request the report lists, with the name a person finds it by in the turn-by-turn page. */
export interface RequestPosition {
  request: ContextRequestRef;
  label: string;
}

export const sameRequest = (left: ContextRequestRef, right: ContextRequestRef): boolean =>
  left.scopeId === right.scopeId && left.turnKey === right.turnKey && left.requestId === right.requestId;

/**
 * Every call of the report that stored its request, in the report's order: a turn's calls by their place in the turn,
 * so "turn 3 · call 2" here is the second row of turn 3 there, then the background tasks' calls.
 */
export function requestPositions(report: UsageReport, t: Translator): RequestPosition[] {
  const positions: RequestPosition[] = [];
  report.turns.forEach((turn, turnIndex) =>
    turn.calls.forEach((call, callIndex) => {
      if (call.request) {
        positions.push({
          request: call.request,
          label: t('contextComposition.request', { turn: turnIndex + 1, call: callIndex + 1 }),
        });
      }
    }),
  );
  report.background.forEach((call, index) => {
    if (call.request) {
      positions.push({ request: call.request, label: t('contextComposition.backgroundRequest', { call: index + 1 }) });
    }
  });
  return positions;
}

/** The most items of a category the analysis prompt names; the rest only count toward the category. */
const PROMPT_ITEMS = 6;

function itemLine(node: ContextNode): string {
  const name = node.name ?? node.segmentId ?? node.kind;
  const offloaded = node.offloadedBytes !== undefined ? ` (summary of ${node.offloadedBytes} bytes)` : '';
  return `${node.kind === 'turn' ? `turn ${node.turn ?? 0}` : name} ${node.tokens}${offloaded}`;
}

/** What the "ask" action sends: the person's request, then the request's composition in figures a model reads plainly. */
export function compositionAnalysisPrompt(composition: ContextComposition, t: Translator): string {
  const lines = [
    `model ${composition.modelId}, agent ${composition.agentId ?? 'unknown'}, ${composition.occupiedTokens} tokens` +
      (composition.promptBudgetTokens ? ` of a ${composition.promptBudgetTokens} prompt budget` : '') +
      (composition.calibrated ? ', scaled to the provider-reported input' : ', estimated'),
    ...composition.categories.map((category) => {
      const top = [...(category.children ?? [])]
        .sort((left, right) => right.tokens - left.tokens)
        .slice(0, PROMPT_ITEMS);
      const deferred = category.category === 'deferred_tools' ? ' (listed by name only, not sent)' : '';
      return `${category.category} ${category.tokens}${deferred}: ${top.map(itemLine).join('; ')}`;
    }),
  ];
  return t('contextComposition.askPrompt', { data: lines.join('\n') });
}
