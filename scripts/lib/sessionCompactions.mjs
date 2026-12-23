/**
 * What each compaction card promised against what the provider then reported: the root conversation's cards, each with
 * the main chain's last request before it and its first request after it. Returns ids, statuses and token counts only.
 */
import { z } from 'zod';
import { scopeKind } from './requestSnapshots.mjs';
import { conversationBlocks } from './sessionPermissions.mjs';

const cardSchema = z.object({
  id: z.string().min(1),
  status: z.string(),
  startedAt: z.number(),
  completedAt: z.number().optional(),
  compactionStats: z.object({ tokensBefore: z.number().optional(), tokensAfter: z.number().optional() }),
});

/**
 * The session's own main-chain requests with a provider report, in the order they were sent. The snapshot directory may
 * hold other sessions, and a request that failed reports nothing: its retry carries the same window.
 */
function mainChainRequests(snapshots, turnIds) {
  const root = snapshots.filter((snapshot) => scopeKind(snapshot) === 'root');
  const scopes = new Set(root.filter(({ turnId }) => turnIds.has(turnId)).map(({ sessionId }) => sessionId));
  return root
    .filter(({ sessionId, usage }) => scopes.has(sessionId) && usage?.inputTokens)
    .map(({ createdAt, usage }) => ({
      sentAt: Date.parse(createdAt),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens ?? null,
    }))
    .sort((a, b) => a.sentAt - b.sentAt);
}

/** Every settled compaction of the root conversation, oldest first; without snapshots there is nothing to compare to. */
export function profileCompactions(sessionDir, snapshots, turnIds) {
  const requests = snapshots ? mainChainRequests(snapshots, turnIds) : [];
  return conversationBlocks(sessionDir)
    .filter((block) => block.kind === 'compaction' && block.status !== 'running')
    .map((block) => {
      const card = cardSchema.safeParse(block);
      if (!card.success) throw new Error(`Malformed compaction card ${block.id}: ${card.error.issues[0]?.message}`);
      return { ...card.data, settledAt: card.data.completedAt ?? card.data.startedAt };
    })
    .sort((a, b) => a.settledAt - b.settledAt)
    .map(({ id, status, settledAt, compactionStats: { tokensBefore = null, tokensAfter = null } }, index, cards) => {
      const from = cards[index - 1]?.settledAt ?? 0;
      const until = cards[index + 1]?.settledAt ?? Infinity;
      const requestBefore = requests.findLast(({ sentAt }) => sentAt >= from && sentAt < settledAt) ?? null;
      const requestAfter = requests.find(({ sentAt }) => sentAt >= settledAt && sentAt < until) ?? null;
      return {
        id,
        status,
        settledAt: new Date(settledAt).toISOString(),
        card: { tokensBefore, tokensAfter },
        requestBefore,
        requestAfter,
        deviationPercent:
          status === 'complete' && tokensAfter !== null && requestAfter
            ? Number(((tokensAfter / requestAfter.inputTokens - 1) * 100).toFixed(2))
            : null,
      };
    });
}
