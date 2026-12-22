import { describe, expect, it, vi } from 'vitest';

/** The work key, and the durable progress behind it; a test that leaves `progress` unset treats every key as progress. */
const work = vi.hoisted(() => ({ key: 'state-1', progress: undefined as string | undefined }));
vi.mock('./ClosingReviewMaterials', () => ({
  closingReviewSources: {},
  readClosingAgreement: () => ({ content: 'agreement' }),
  readClosingWorkIndex: async () => ({ userMessages: [] }),
  closingWorkKey: (_index: unknown, target: string | { disposition: string }) =>
    `${typeof target === 'string' ? target : target.disposition}:${work.key}`,
  closingProgressKey: () => work.progress ?? work.key,
  buildClosingReviewMaterials: () => ({ content: '{}' }),
}));

import { AppError } from '@shared/errors/appError';
import {
  CLOSING_PAUSE_INSTRUCTION,
  CLOSING_REVIEW_REJECTION_LIMIT,
  CLOSING_REVIEW_STALL_LIMIT,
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
  action: {
    kind: 'investigate',
    instruction: 'Delegate the original and the read record to the Verifier.',
    decides: 'A mismatch with the original would retract the provenance sentence.',
    refs: [],
  },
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
    expect(first.text).toContain(
      'What it decides: A mismatch with the original would retract the provenance sentence.',
    );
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

  it('keeps investigating while every rejection follows progress, and pauses after two in a row without any', async () => {
    const runReview = vi.fn<ClosingReviewRunner>().mockResolvedValue(REJECT);
    const gate = gateWith(runReview);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      work.key = `moving-${attempt}`;
      work.progress = `records-${attempt}`;
      expect((await gate.decide(partial, `call-${attempt}`, signal())).text).toContain('call turn_complete again');
    }
    expect(gate.pausedForUser).toBe(false);
    // Only reads happened since: the work key moved, the durable investigation did not.
    for (let stall = 1; stall < CLOSING_REVIEW_STALL_LIMIT; stall += 1) {
      work.key = `reading-${stall}`;
      await gate.decide(partial, `call-read-${stall}`, signal());
      expect(gate.pausedForUser).toBe(false);
    }
    work.key = 'reading-last';
    const last = await gate.decide(partial, 'call-last', signal());
    work.progress = undefined;
    expect(last).toMatchObject({ accepted: false, details: { verdict: 'reject', reused: false } });
    expect(last.text).toContain('2 times in a row with no new record');
    expect(last.text).toContain(CLOSING_PAUSE_INSTRUCTION);
    expect(gate.pausedForUser).toBe(true);
    expect(gate.pendingObligation()).toBeUndefined();
  });

  it('ends a review that keeps raising new requests at the backstop, and spends nothing on refusals or questions', async () => {
    const runReview = vi.fn<ClosingReviewRunner>().mockResolvedValue(rejectWith('ask_user'));
    const gate = gateWith(runReview);
    for (let refusal = 1; refusal <= 10; refusal += 1) {
      expect(gate.noteDeclaration()).toBe(false);
      expect(gate.noteRefusedDeclaration([gap(`direct_task:${refusal}`)])).toBe(false);
    }
    for (let question = 1; question <= CLOSING_REVIEW_REJECTION_LIMIT + 1; question += 1) {
      work.key = `asked-${question}`;
      await gate.decide(partial, `call-ask-${question}`, signal());
    }
    expect(gate.pausedForUser).toBe(false);
    runReview.mockResolvedValue(REJECT);
    for (let attempt = 1; attempt < CLOSING_REVIEW_REJECTION_LIMIT; attempt += 1) {
      work.key = `new-request-${attempt}`;
      expect(gate.noteDeclaration()).toBe(false);
      await gate.decide(partial, `call-${attempt}`, signal());
      expect(gate.pausedForUser).toBe(false);
    }
    work.key = 'new-request-last';
    const last = await gate.decide(partial, 'call-last', signal());
    expect(last.text).toContain('asked for more work 8 times');
    expect(gate.pausedForUser).toBe(true);
    expect(gate.noteDeclaration()).toBe(true);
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

  it('counts a check that names different records each time as progress, and the same records as a stall', () => {
    const gate = gateWith(vi.fn<ClosingReviewRunner>());
    const unread = (records: string) => gap('mission_completion', { reason: `Not read by any review: ${records}.` });
    expect(gate.noteRefusedDeclaration([unread('receipts r1, r2')])).toBe(false);
    expect(gate.noteRefusedDeclaration([unread('evidence ev-1716')])).toBe(false);
    expect(gate.noteRefusedDeclaration([unread('claim claim-static')])).toBe(false);
    expect(gate.noteRefusedDeclaration([unread('claim claim-static')])).toBe(false);
    expect(gate.noteRefusedDeclaration([unread('claim claim-static')])).toBe(true);
    expect(gate.pauseNotice()).toContain('claim claim-static');
  });

  it('counts a reused verdict as standing still and complying with a disposition correction as progress', async () => {
    const runReview = vi
      .fn<ClosingReviewRunner>()
      .mockResolvedValueOnce(rejectWith('correct_disposition'))
      .mockResolvedValueOnce(rejectWith('investigate'));
    const gate = gateWith(runReview);
    const completed: TurnCompletionDeclaration = { disposition: 'completed', evidenceRefs: [] };
    work.key = 'unchanged';
    await gate.decide(completed, 'call-1', signal());
    // The disposition changed as asked, with no new investigation: progress, so no stall yet.
    await gate.decide(partial, 'call-2', signal());
    expect(gate.pausedForUser).toBe(false);
    await gate.decide(partial, 'call-3', signal());
    expect(gate.pausedForUser).toBe(false);
    await gate.decide(partial, 'call-4', signal());
    expect(gate.pausedForUser).toBe(true);
    expect(runReview).toHaveBeenCalledTimes(2);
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

  it('runs a spent cycle once more inside the same declaration and then ends the turn', async () => {
    work.key = 'flaky';
    const spent = new ClosingReviewCycleError(new AppError('CLOSING_REVIEW_TIMEOUT', 'slow'), true, 6);
    const retried = vi.fn<ClosingReviewRunner>().mockRejectedValueOnce(spent).mockResolvedValueOnce(ACCEPT);
    const recovered = await gateWith(retried).decide(partial, 'call-1', signal());
    expect(recovered).toMatchObject({ accepted: true });
    expect(retried).toHaveBeenCalledTimes(2);

    work.key = 'still-flaky';
    const failing = vi.fn<ClosingReviewRunner>().mockRejectedValue(spent);
    const gate = gateWith(failing);
    const decision = await gate.decide(partial, 'call-2', signal());
    expect(failing).toHaveBeenCalledTimes(2);
    expect(decision.text).toContain('The turn stops now');
    expect(gate.terminalFailure).toMatchObject({ toolCallId: 'call-2', error: { code: 'CLOSING_REVIEW_TIMEOUT' } });
  });

  it('tells the second cycle why the first one was refused, and the turn why the review could not finish', async () => {
    work.key = 'refused';
    const refused = new ClosingReviewCycleError(new AppError('CLOSING_REVIEW_INVALID', 'basis is too long'), true, 3);
    const runner = vi.fn<ClosingReviewRunner>().mockRejectedValue(refused);
    const decision = await gateWith(runner).decide(partial, 'call', signal());
    expect(runner.mock.calls.map(([input]) => input.correction)).toEqual([undefined, 'basis is too long']);
    expect(decision.text).toContain('CLOSING_REVIEW_INVALID: basis is too long');
  });

  it('ends the turn at once on a failure a retry cannot change', async () => {
    work.key = 'final';
    const final = new ClosingReviewCycleError(new AppError('CLOSING_REVIEW_PROVIDER_FAILED', 'denied'), false, 1);
    const runner = vi.fn<ClosingReviewRunner>().mockRejectedValue(final);
    const gate = gateWith(runner);
    const decision = await gate.decide(partial, 'call', signal());
    expect(runner).toHaveBeenCalledTimes(1);
    expect(decision.text).toContain('The turn stops now');
    expect(gate.terminalFailure?.error.code).toBe('CLOSING_REVIEW_PROVIDER_FAILED');
  });

  it('tells the model a declaration too large for the review to read can be shortened, once', async () => {
    work.key = 'too-large';
    const large = new ClosingReviewCycleError(new AppError('CLOSING_REVIEW_CONTEXT_LIMIT', 'too large'), false, 1);
    const gate = gateWith(vi.fn<ClosingReviewRunner>().mockRejectedValue(large));
    const first = await gate.decide(partial, 'call-1', signal());
    expect(first.text).toContain('A shorter declaration may pass');
    expect(gate.terminalFailure).toBeNull();
    expect(gate.pendingObligation()).toContain('shorter declaration');
    await gate.decide(partial, 'call-2', signal());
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
