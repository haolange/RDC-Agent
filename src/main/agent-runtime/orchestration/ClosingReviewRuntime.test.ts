import { describe, expect, it, vi } from 'vitest';

const verdictRequest = vi.hoisted(() => ({ requestStrictVerdict: vi.fn() }));
vi.mock('../prompt/VerdictRequest', () => verdictRequest);
const log = vi.hoisted(() => vi.fn());
vi.mock('../../runtime/RuntimeLogService', () => ({ runtimeLogService: { log } }));

import { AppError } from '@shared/errors/appError';
import {
  CLOSING_REVIEW_ATTEMPTS,
  CLOSING_REVIEW_MAX_TOKENS,
  ClosingReviewCycleError,
  ClosingReviewVerdictSchema,
  requestClosingReview,
  runClosingReviewCycle,
} from './ClosingReviewRuntime';

const HASH = 'b'.repeat(64);
const reject = (uri: string) => ({
  verdict: 'reject' as const,
  basis: '归档里还有原图和读取记录，可以离线核对来源。',
  action: {
    kind: 'investigate' as const,
    instruction: '把原图和读取记录交给 Verifier 核对。',
    decides: '若原图与裁切区域对不上，结论里的来源一句就不成立。',
    refs: [{ uri, hash: HASH }],
  },
});

describe('closing review verdict', () => {
  it('pairs accept with no action, keeps identifiers out of the human text and refs to exact pairs', () => {
    expect(ClosingReviewVerdictSchema.safeParse(reject('session://a')).success).toBe(true);
    expect(ClosingReviewVerdictSchema.safeParse({ ...reject('session://a'), verdict: 'accept' }).success).toBe(false);
    expect(ClosingReviewVerdictSchema.safeParse({ verdict: 'reject', basis: 'x', action: null }).success).toBe(false);
    expect(
      ClosingReviewVerdictSchema.safeParse({ ...reject('session://a'), basis: 'see session://investigation/x' })
        .success,
    ).toBe(false);
    expect(
      ClosingReviewVerdictSchema.safeParse({ verdict: 'accept', basis: '目标已全部回答。', action: null }).success,
    ).toBe(true);
  });

  it('requires a requested check to say what it decides, and nothing else to carry that', () => {
    const { decides: _decides, ...unexplained } = reject('session://a').action;
    expect(ClosingReviewVerdictSchema.safeParse({ ...reject('session://a'), action: unexplained }).success).toBe(false);
    const question = { kind: 'ask_user' as const, instruction: '请提供原图。', refs: [] };
    expect(ClosingReviewVerdictSchema.safeParse({ ...reject('session://a'), action: question }).success).toBe(true);
    expect(
      ClosingReviewVerdictSchema.safeParse({
        ...reject('session://a'),
        action: { ...question, decides: '原图决定来源。' },
      }).success,
    ).toBe(false);
  });

  it('normalizes sha256:-prefixed action ref hashes and uses a 16384 output token ceiling', () => {
    expect(CLOSING_REVIEW_MAX_TOKENS).toBe(16_384);
    const parsed = ClosingReviewVerdictSchema.parse({
      ...reject('session://a'),
      action: {
        kind: 'investigate',
        instruction: '核对证据引用。',
        decides: '引用对不上时结论需要收窄。',
        refs: [{ uri: 'session://a', hash: `sha256:${HASH}` }],
      },
    });
    expect(parsed.action?.refs[0]?.hash).toBe(HASH);
  });

  it('keeps every reference copied from what was sent, the plan appendix included, and only leaves out the rest', async () => {
    const appendix = `## Execution references\n- 着色器反汇编：session://artifacts/tool-outputs/ps.txt (SHA-256 ${'C'.repeat(64)})`;
    const input = {
      sessionId: 'session',
      route: { status: 'ready', requestPlan: {}, reasoning: {} } as never,
      credentialHandle: 'lease',
      agreement: JSON.stringify({ plan: { markdown: appendix } }),
      materials: JSON.stringify({
        evidenceRefs: [{ uri: 'session://investigation/archive/original.json', hash: HASH }],
      }),
      signal: new AbortController().signal,
    };
    const sent = [
      { uri: 'session://artifacts/tool-outputs/ps.txt', hash: 'c'.repeat(64) },
      { uri: 'session://investigation/archive/original.json', hash: HASH },
    ];
    const unsent = [
      { uri: 'session://investigation/invented.json', hash: HASH },
      { uri: 'session://artifacts/tool-outputs/ps.txt', hash: '' },
      { uri: 'session://artifacts/tool-outputs/ps.txt', hash: 'd'.repeat(64) },
    ];
    const verdict = reject('session://a');
    const reply = ClosingReviewVerdictSchema.parse({
      ...verdict,
      action: { ...verdict.action, refs: [...sent, ...unsent] },
    });
    verdictRequest.requestStrictVerdict.mockResolvedValueOnce(reply);
    await expect(requestClosingReview(input)).resolves.toEqual({
      ...verdict,
      action: { ...verdict.action, refs: sent },
    });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ summary: expect.stringContaining('3 reference(s)') }));
  });
});

describe('closing review cycle', () => {
  const signal = () => new AbortController().signal;

  it('retries retryable failures three times with growing pauses, then reports the cycle as spent', async () => {
    const pauses: number[] = [];
    const attempt = vi.fn(async () => {
      throw new AppError('CLOSING_REVIEW_TIMEOUT', 'slow');
    });
    const failure = await runClosingReviewCycle({
      attempt,
      signal: signal(),
      wallMsLeft: () => null,
      sleep: async (ms) => {
        pauses.push(ms);
      },
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ClosingReviewCycleError);
    expect(failure).toMatchObject({ exhausted: true, attempts: CLOSING_REVIEW_ATTEMPTS });
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(pauses).toEqual([1000, 2000]);
  });

  it('returns the first verdict a retry produces, telling each retry why the last reply was refused', async () => {
    const told: Array<string | undefined> = [];
    const failures = [
      new AppError('CLOSING_REVIEW_INVALID', 'not json'),
      new AppError('CLOSING_REVIEW_TIMEOUT', 'slow'),
    ];
    const verdict = await runClosingReviewCycle({
      attempt: async (correction) => {
        told.push(correction);
        const failure = failures.shift();
        if (failure) throw failure;
        return 'verdict';
      },
      signal: signal(),
      wallMsLeft: () => null,
      sleep: async () => undefined,
    });
    expect(verdict).toBe('verdict');
    expect(told).toEqual([undefined, 'not json', undefined]);
  });

  it('stops at once on a failure a retry cannot change, and when the wall clock cannot afford the pause', async () => {
    const final = vi.fn(async () => {
      throw new AppError('CLOSING_REVIEW_ROUTE_UNAVAILABLE', 'signed out');
    });
    await expect(
      runClosingReviewCycle({ attempt: final, signal: signal(), wallMsLeft: () => null, sleep: async () => undefined }),
    ).rejects.toMatchObject({ exhausted: false, failure: { code: 'CLOSING_REVIEW_ROUTE_UNAVAILABLE' } });
    expect(final).toHaveBeenCalledTimes(1);
    const slow = vi.fn(async () => {
      throw new AppError('CLOSING_REVIEW_TIMEOUT', 'slow');
    });
    await expect(
      runClosingReviewCycle({ attempt: slow, signal: signal(), wallMsLeft: () => 500, sleep: async () => undefined }),
    ).rejects.toMatchObject({ exhausted: true, attempts: 1 });
  });

  it('lets cancellation through without counting it as a failed review', async () => {
    const controller = new AbortController();
    const attempt = vi.fn(async () => {
      controller.abort();
      throw new Error('aborted');
    });
    await expect(
      runClosingReviewCycle({ attempt, signal: controller.signal, wallMsLeft: () => null }),
    ).rejects.toMatchObject({ code: 'CLOSING_REVIEW_CANCELLED' });
    expect(attempt).toHaveBeenCalledTimes(1);
  });
});
