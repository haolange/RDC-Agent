import { beforeEach, expect, it, vi } from 'vitest';
import { answerPlanReview } from './answerPlanReview';
import type { PlanApprovalRequest } from '@shared/types/planReview';

const f = vi.hoisted(() => ({
  answer: vi.fn(),
  projection: vi.fn(),
  activeTurnExit: vi.fn(),
  sendMessage: vi.fn(),
  readSessionSnapshot: vi.fn(),
}));
vi.mock('../agent-runtime/interactions/AgentPlanReviewRequestService', () => ({ agentPlanReviewRequestService: f }));
vi.mock('./ConversationService', () => ({ conversationService: f }));
vi.mock('../sessions/store/sessionStores', () => ({ sessionRecordStore: f }));

const target = { agent: 'general', label: 'Execute' };
const request: PlanApprovalRequest = {
  sessionId: 's',
  reviewId: 'review',
  decision: { kind: 'approve', handoff: target },
  expectedPlanHash: 'reviewed',
  model: null,
  controls: { reasoningLevel: 'low', fastModel: false, maxContextMode: false },
  baseRevision: { epoch: 'e', n: 1 },
  replayDeviceId: 'device',
};
const session = { record: { sessionId: 's', projectId: 'project', agentId: 'general', modelOverride: null } };
const retryPlan = { planId: 'p', revision: 1, expectedHash: 'frozen' };
const handoff = { ...target, ...retryPlan, send: true, prompt: 'Execute the frozen plan.' };
const approval = { decision: 'approve', session, handoff };
const pending = { approvedHandoff: { ...handoff, planHash: retryPlan.expectedHash } };
beforeEach(() => {
  vi.resetAllMocks();
  f.answer.mockResolvedValue(approval);
  f.projection.mockReturnValue({});
  f.readSessionSnapshot.mockReturnValue(session);
  f.sendMessage.mockResolvedValue({ turnId: 'general-turn' });
});
it('dispatches the frozen prompt once after the planning turn exits without carrying its controls', async () => {
  let finish!: (done: boolean) => void;
  f.activeTurnExit.mockReturnValue(
    new Promise<boolean>((resolve) => {
      finish = resolve;
    }),
  );
  const result = answerPlanReview(request);
  await Promise.resolve();
  expect(f.sendMessage).not.toHaveBeenCalled();
  finish(true);
  await expect(result).resolves.toMatchObject({ execution: { turnId: 'general-turn' } });
  expect(f.sendMessage).toHaveBeenCalledExactlyOnceWith({
    requestId: expect.any(String),
    agentId: 'general',
    projectId: 'project',
    sessionId: 's',
    message: handoff.prompt,
    inputSource: 'host',
    replayDeviceId: 'device',
    planReference: { intent: 'execute', sessionId: 's', ...retryPlan },
  });
});
it('keeps a rejected start recoverable, retries without another approval and refuses a consumed offer', async () => {
  f.sendMessage.mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'));
  f.projection.mockReturnValueOnce({ ...pending, error: 'MODEL_UNAVAILABLE' }).mockReturnValueOnce(pending);
  await expect(answerPlanReview(request)).resolves.toMatchObject({
    planReview: { ...pending, error: 'MODEL_UNAVAILABLE' },
  });
  expect(f.projection).toHaveBeenCalledWith('s', 'MODEL_UNAVAILABLE');
  const retry = { sessionId: 's', retryPlan };
  await expect(answerPlanReview(retry)).resolves.toMatchObject({ execution: { turnId: 'general-turn' } });
  await expect(answerPlanReview(retry)).rejects.toMatchObject({ code: 'PLAN_APPROVAL_CHANGED' });
  expect(f.answer).toHaveBeenCalledOnce();
  expect(f.sendMessage).toHaveBeenCalledTimes(2);
});
it('does not execute after a cancelled planning turn or for a prefill declaration', async () => {
  f.activeTurnExit.mockResolvedValue(false);
  f.projection.mockReturnValue(pending);
  await answerPlanReview(request);
  f.answer.mockResolvedValue({ ...approval, handoff: { ...handoff, send: false } });
  await answerPlanReview(request);
  expect(f.sendMessage).not.toHaveBeenCalled();
});
