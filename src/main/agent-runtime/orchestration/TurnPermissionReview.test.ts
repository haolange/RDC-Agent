import { beforeEach, expect, it, vi } from 'vitest';
import { createTurnPermissionReview } from './TurnPermissionReview';
import type { AgentTurnRun } from './AgentTurnRunner';

const executed = vi.hoisted(() => vi.fn());
vi.mock('../permissions/PermissionReviewRuntime', async (original) => ({
  ...(await original<typeof import('../permissions/PermissionReviewRuntime')>()),
  executePermissionReview: executed,
}));
vi.mock('./ReviewRoutes', () => ({
  withFrozenReviewRoute: (_route: unknown, _lease: unknown, _fail: unknown, run: (route: unknown) => unknown) =>
    run({ requestPlan: {}, reasoning: null }),
}));

beforeEach(() => executed.mockReset().mockResolvedValue({ verdict: 'allow', failedChecks: [], reason: 'ok' }));

it('reviews a delegated command against the live root messages, never the delegated task text', async () => {
  const messages = ['Why does the hair look white?'];
  const { reviewPermission } = createTurnPermissionReview({
    input: { projectId: null, agentId: 'executor', content: 'delegated task: decode the bytes' },
    executionScopeId: 'root::subagent::child',
    requestPlan: { providerId: 'provider' },
    turnHandle: { turnId: 'turn', captureControl: null, reviewUserMessages: () => messages },
    preparedRuntime: {
      effectivePlan: { accessCeiling: 'full', delegationCapsule: { task: 'delegated task: decode the bytes' } },
      approvedExecution: null,
      permissionReview: async () => ({}),
    },
  } as unknown as AgentTurnRun);
  const action = { tool: 'shell', arguments: { command: 'python -c "print(1)"' } };

  await reviewPermission(action);
  messages.push('Only look at the front view.');
  await reviewPermission(action);

  const authorities = executed.mock.calls.map(([call]) => JSON.parse(call.authority));
  expect(authorities).toEqual([
    { delegated: true, userMessages: ['Why does the hair look white?'] },
    { delegated: true, userMessages: ['Why does the hair look white?', 'Only look at the front view.'] },
  ]);
});
