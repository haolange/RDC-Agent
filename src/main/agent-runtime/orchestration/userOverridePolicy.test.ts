import { describe, expect, it } from 'vitest';
import { assertWaivableChecks, listEligibleUserOverrideMessages } from './userOverridePolicy';
import type { ConversationMessage } from '@shared/types/conversation';

function userMsg(
  id: string,
  turnId: string,
  content: string,
  createdAt: number,
  intent?: 'execute' | 'revise',
): ConversationMessage {
  return {
    id,
    turnId,
    sessionId: 'sess-1',
    projectId: 'proj-1',
    role: 'user',
    content,
    createdAt,
    ...(intent
      ? {
          planReference: {
            intent,
            planId: 'plan-1',
            revision: 1,
            hash: 'a'.repeat(64),
            uri: 'session://plans/plan-1.md',
            title: 'Plan',
            agentId: 'general',
          },
        }
      : {}),
  };
}

describe('userOverridePolicy', () => {
  it('only accepts human-authored branch messages created strictly after plan approval', () => {
    const preApproval = userMsg('msg-before', 'turn-1', 'Start investigating', 1_000);
    const handoffExec = userMsg('msg-handoff', 'turn-2', 'Execute the approved plan', 2_100, 'execute');
    const hostSynthetic = userMsg('host-auto-1', 'turn-2', 'Stop now', 2_200);
    const otherBranch = userMsg('msg-other-branch', 'turn-other', 'Stop now', 2_300);
    const postApprovalStop = userMsg('msg-stop', 'turn-3', '就按当前现状收口，不做额外验证了', 2_500);

    const eligible = listEligibleUserOverrideMessages({
      history: [preApproval, handoffExec, hostSynthetic, otherBranch],
      currentUserMessage: postApprovalStop,
      visibleTurnIds: new Set(['turn-1', 'turn-2', 'turn-3']),
      approvedAt: 2_000,
    });

    expect(eligible.map((item) => item.userMessageId)).toEqual(['msg-stop']);
  });

  it('allows domain verification waivers while strictly blocking non-waivable security/sandbox/integrity checks', () => {
    expect(assertWaivableChecks(['independent_verifier', 'aba_counterfactual_experiment'])).toEqual([
      'independent_verifier',
      'aba_counterfactual_experiment',
    ]);

    for (const forbidden of [
      'sandbox:policy_ceiling',
      'security_approval',
      'hash_integrity',
      'STORAGE_CORRUPT',
      'HOOK_DENIED',
      'secret_redaction',
    ]) {
      expect(() => assertWaivableChecks([forbidden])).toThrow(/non-waivable/i);
    }
  });
});
