import { describe, expect, it, vi } from 'vitest';

const work = vi.hoisted(() => ({ key: 'state-1' }));
vi.mock('./ClosingReviewMaterials', () => ({
  closingReviewSources: {},
  readClosingAgreement: () => ({ content: 'agreement', planMarkdown: '', refs: new Set<string>() }),
  readClosingWorkIndex: async () => ({ userMessages: [] }),
  closingWorkKey: (_index: unknown, target: string | { disposition: string }) =>
    `${typeof target === 'string' ? target : target.disposition}:${work.key}`,
  buildClosingReviewMaterials: () => ({ content: '{}', refs: new Set<string>() }),
}));

import { AppError } from '@shared/errors/appError';
import {
  CLOSING_PAUSE_INSTRUCTION,
  CLOSING_REVIEW_REJECTION_LIMIT,
  createClosingReviewGate,
  type ClosingReviewRunner,
} from './ClosingReviewGate';
import { ClosingReviewCycleError, type ClosingReviewVerdict } from './ClosingReviewRuntime';
import type { ClosingReviewSubject } from './ClosingReviewMaterials';
import type { CompletionGap } from './TurnCompletionChecklist';
import type { TurnCompletionDeclaration } from './TurnCoordinator';

const REJECT: ClosingReviewVerdict = {
  verdict: 'reject',
  basis: 'A permitted provenance check remains.',
  action: { kind: 'investigate', instruction: 'Delegate the original and the read record to the Verifier.', refs: [] },
};
const ACCEPT: ClosingReviewVerdict = { verdict: 'accept', basis: 'Nothing permitted remains.', action: null };
const partial: TurnCompletionDeclaration = { disposition: 'partial', evidenceRefs: [] };
const rejectWith = (kind: 'investigate' | 'ask_user' | 'correct_disposition'): ClosingReviewVerdict => ({
  verdict: 'reject',
  basis: 'Something remains.',
  action: { kind, instruction: `Do the ${kind} step.`, refs: [] },
});
const gap = (id: string, extra: Partial<CompletionGap> = {}): CompletionGap => ({
  id,
  code: 'TASK_COMPLETION_DENIED',
  reason: `${id} is not settled.`,
  fix: 'Settle it.',
  ...extra,
});

function gateWith(
  runReview: ClosingReviewRunner,
  options: { requestsLeft?: number | null; current?: () => boolean; userMessages?: () => readonly string[] } = {},
) {
  const subject = {
    userMessages: options.userMessages ?? (() => []),
    budget: () => ({
      providerRequestsLeft: options.requestsLeft ?? null,
      providerRequestLimit: null,
      toolCalls: 0,
      maxToolCalls: null,
      wallMsLeft: null,
    }),
  } as unknown as ClosingReviewSubject;
  return createClosingReviewGate({
    subject,
    loadRoute: async () =>
      ({
        status: 'ready',
        requestPlan: { contextBudgetTokens: 200_000, contextWindowTokens: 200_000 },
        reasoning: {},
      }) as never,
    runReview,
    isCurrent: options.current ?? (() => true),
    assertExecutionCurrent: () => undefined,
  });
}
const signal = () => new AbortController().signal;

describe('closing review gate', () => {
  it('reevaluates a paused declaration when an interjection supplies a new user decision', () => {
    const original = 'Investigate the issue.';
    const stop = 'Stop and deliver the draft.';
    let userMessages = [original];
    const gate = gateWith(vi.fn(), { userMessages: () => userMessages });
    gate.noteRefusedDeclaration([gap('report')]);
    gate.noteRefusedDeclaration([gap('report')]);
    expect(gate.noteRefusedDeclaration([gap('report')])).toBe(true);
    const override = { userMessageId: 'input', reason: 'User requested partial delivery.', verifiedUserMessage: stop };
    expect(gate.noteDeclaration(override)).toBe(true);
    userMessages = [...userMessages, stop];
    expect(gate.noteDeclaration(override)).toBe(false);
    expect(gate.pausedForUser).toBe(false);
  });

  it('keeps a rejection for the same declaration and work, and asks again once the work changes', async () => {
    work.key = 'state-1';
    const runReview = vi.fn<ClosingReviewRunner>().mockResolvedValueOnce(REJECT).mockResolvedValueOnce(ACCEPT);
    const gate = gateWith(runReview);
    const first = await gate.decide(partial, 'call-1', signal());
    expect(first).toMatchObject({ accepted: false, details: { verdict: 'reject', reused: false } });
    expect(first.text).toContain('Turn completion not accepted: partial.');
    expect(gate.pendingObligation()).toContain('Delegate the original');
    const again = await gate.decide(partial, 'call-2', signal());
    expect(again).toMatchObject({ accepted: false, details: { verdict: 'reject', reused: true } });
    expect(runReview).toHaveBeenCalledTimes(1);
    work.key = 'state-2';
    const accepted = await gate.decide(partial, 'call-3', signal());
    expect(accepted).toMatchObject({ accepted: true, details: { verdict: 'accept' } });
    expect(gate.pendingObligation()).toBeUndefined();
    expect(await gate.acceptedIsCurrent()).toBe(true);
    work.key = 'state-3';
    expect(await gate.acceptedIsCurrent()).toBe(false);
  });

  it('hands the result to the user after three fresh requests for more investigation', async () => {
    const runReview = vi.fn<ClosingReviewRunner>().mockResolvedValue(REJECT);
    const gate = gateWith(runReview);
    for (let attempt = 1; attempt < CLOSING_REVIEW_REJECTION_LIMIT; attempt += 1) {
      work.key = `limit-${attempt}`;
      expect((await gate.decide(partial, `call-${attempt}`, signal())).text).toContain('call turn_complete again');
    }
    expect(gate.pausedForUser).toBe(false);
    work.key = 'limit-last';
    const last = await gate.decide(partial, 'call-last', signal());
    expect(last).toMatchObject({ accepted: false, details: { verdict: 'reject', reused: false } });
    expect(last.text).toContain('asked for further investigation 3 times');
    expect(last.text).toContain(CLOSING_PAUSE_INSTRUCTION);
    expect(gate.pausedForUser).toBe(true);
    expect(gate.pendingObligation()).toBeUndefined();
  });

  it('keeps the whole review budget after program refusals that each named different items', async () => {
    const gate = gateWith(vi.fn<ClosingReviewRunner>().mockResolvedValue(REJECT));
    for (let refusal = 1; refusal <= 4; refusal += 1) {
      expect(gate.noteDeclaration()).toBe(false);
      expect(gate.noteRefusedDeclaration([gap(`direct_task:${refusal}`)])).toBe(false);
    }
    for (let attempt = 1; attempt < CLOSING_REVIEW_REJECTION_LIMIT; attempt += 1) {
      work.key = `after-refusals-${attempt}`;
      gate.noteDeclaration();
      await gate.decide(partial, `call-${attempt}`, signal());
      expect(gate.pausedForUser).toBe(false);
    }
    work.key = 'after-refusals-last';
    gate.noteDeclaration();
    await gate.decide(partial, 'call-last', signal());
    expect(gate.pausedForUser).toBe(true);
  });

  it('pauses once one named item stays unmet across three declarations, and names it', () => {
    const gate = gateWith(vi.fn<ClosingReviewRunner>());
    const stuck = gap('delegation:exec-1', { reason: 'delegated execution exec-1 is still active.' });
    const waiting = gap('task_outputs', { pendingOn: 'owning_task' });
    expect(gate.noteRefusedDeclaration([stuck, gap('direct_task:a')])).toBe(false);
    // direct_task:a was fixed, so this declaration made progress even though the delegation is still named.
    expect(gate.noteRefusedDeclaration([stuck, waiting])).toBe(false);
    expect(gate.noteRefusedDeclaration([stuck, waiting])).toBe(false);
    expect(gate.noteRefusedDeclaration([stuck, waiting])).toBe(true);
    expect(gate.pauseNotice()).toContain('[delegation:exec-1] (delegated execution exec-1 is still active.)');
    expect(gate.pauseNotice()).not.toContain('task_outputs');
    expect(gate.pauseNotice()).toContain(CLOSING_PAUSE_INSTRUCTION);
  });

  it('does not count questions for the user, a first disposition correction, or a reused verdict', async () => {
    const runReview = vi
      .fn<ClosingReviewRunner>()
      .mockResolvedValueOnce(rejectWith('ask_user'))
      .mockResolvedValueOnce(rejectWith('ask_user'))
      .mockResolvedValueOnce(rejectWith('correct_disposition'))
      .mockResolvedValueOnce(rejectWith('investigate'))
      .mockResolvedValueOnce(rejectWith('investigate'))
      .mockResolvedValueOnce(rejectWith('correct_disposition'));
    const gate = gateWith(runReview);
    for (const [index, key] of ['ask-1', 'ask-2', 'ask-2', 'correct-1', 'investigate-1', 'investigate-2'].entries()) {
      work.key = key;
      await gate.decide(partial, `call-${index}`, signal());
      expect(gate.pausedForUser).toBe(false);
    }
    work.key = 'correct-2';
    await gate.decide(partial, 'call-last', signal());
    expect(gate.pausedForUser).toBe(true);
    expect(runReview).toHaveBeenCalledTimes(6);
  });

  it('discards a verdict that arrives after the turn stopped or moved on', async () => {
    work.key = 'late';
    let current = true;
    const gate = gateWith(
      async () => {
        current = false;
        return ACCEPT;
      },
      { current: () => current },
    );
    await expect(gate.decide(partial, 'call', signal())).rejects.toMatchObject({ code: 'CLOSING_REVIEW_CANCELLED' });
    expect(await gate.acceptedIsCurrent()).toBe(false);
  });

  it('allows one more declaration after a spent cycle and ends the turn when the next one fails too', async () => {
    work.key = 'flaky';
    const spent = new ClosingReviewCycleError(new AppError('CLOSING_REVIEW_TIMEOUT', 'slow'), true, 6);
    const gate = gateWith(vi.fn<ClosingReviewRunner>().mockRejectedValue(spent));
    const first = await gate.decide(partial, 'call-1', signal());
    expect(first).toMatchObject({
      accepted: false,
      details: { verdict: 'unavailable', errorCode: 'CLOSING_REVIEW_TIMEOUT' },
    });
    expect(gate.terminalFailure).toBeNull();
    expect(gate.pendingObligation()).toContain('Closing Review Incomplete');
    await gate.decide(partial, 'call-2', signal());
    expect(gate.terminalFailure).toMatchObject({ toolCallId: 'call-2', error: { code: 'CLOSING_REVIEW_TIMEOUT' } });
  });

  it('ends the turn at once on a failure a retry cannot change', async () => {
    work.key = 'final';
    const final = new ClosingReviewCycleError(new AppError('CLOSING_REVIEW_CONTEXT_LIMIT', 'too large'), false, 1);
    const gate = gateWith(vi.fn<ClosingReviewRunner>().mockRejectedValue(final));
    const decision = await gate.decide(partial, 'call', signal());
    expect(decision.text).toContain('The turn stops now');
    expect(gate.terminalFailure?.error.code).toBe('CLOSING_REVIEW_CONTEXT_LIMIT');
  });

  it('tells the investigator honestly how much budget a rejected action can still use', async () => {
    work.key = 'budget-a';
    const roomy = await gateWith(async () => REJECT, { requestsLeft: 4 }).decide(partial, 'call', signal());
    expect(roomy.text).toContain('3 model requests remain');
    expect(roomy.text).toContain('budget_paused');
    work.key = 'budget-b';
    const spent = await gateWith(async () => REJECT, { requestsLeft: 2 }).decide(partial, 'call', signal());
    expect(spent.text).toContain('No request with tools remains');
  });

  it('evaluates previewCompletedGaps for non-completed declarations to eliminate Catch-22', async () => {
    work.key = 'catch22';
    const previewCompletedGaps = vi.fn(async () => [gap('mission_report:checkpoint')]);
    const runReview = vi.fn<ClosingReviewRunner>().mockResolvedValue(ACCEPT);
    const gate = createClosingReviewGate({
      subject: {
        userMessages: () => [],
        previewCompletedGaps,
        budget: () => ({
          providerRequestsLeft: null,
          providerRequestLimit: null,
          toolCalls: 0,
          maxToolCalls: null,
          wallMsLeft: null,
        }),
      } as unknown as ClosingReviewSubject,
      loadRoute: async () =>
        ({
          status: 'ready',
          requestPlan: { contextBudgetTokens: 200_000, contextWindowTokens: 200_000 },
          reasoning: {},
        }) as never,
      runReview,
      isCurrent: () => true,
      assertExecutionCurrent: () => undefined,
    });
    const res = await gate.decide(partial, 'call-c22', signal());
    expect(res.accepted).toBe(true);
    expect(previewCompletedGaps).toHaveBeenCalledTimes(1);
  });
});
