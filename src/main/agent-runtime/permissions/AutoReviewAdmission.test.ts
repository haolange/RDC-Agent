import { beforeEach, describe, expect, it, vi } from 'vitest';

const audit = vi.hoisted(() => ({ record: vi.fn() }));
const evaluate = vi.hoisted(() => vi.fn());
vi.mock('../../runtime/AuditLog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../runtime/AuditLog')>()),
  auditLog: audit,
}));
vi.mock('./AgentPermissionPolicy', () => ({ agentPermissionPolicyService: { evaluate } }));

import { agentToolApprovalRequestService } from './AgentToolApprovalRequestService';
import { registerAdmissionAdapter, TurnAdmission, type AdmissionAssessment } from './PermissionAdmission';
import { authorizeToolPermission, ToolPermissionDenied } from './ToolPermissionAuthorization';
import type { PermissionReviewer } from './PermissionReviewRuntime';
import type { RuntimePermissionState } from '@shared/types/runtimePermission';
import type { AgentEvent } from '@shared/types/agentRuntime';

let assessment: AdmissionAssessment | null = null;
registerAdmissionAdapter((request) => (request.toolCall.name === 'admission-flow' ? assessment : null));

const turn = () =>
  new TurnAdmission({
    sessionId: 'session',
    projectId: 'project',
    turnId: 'turn',
    agentId: 'general',
    accessCeiling: 'full',
    captureScope: null,
    captureReadiness: () => null,
  });
function flow(
  reviewer: PermissionReviewer,
  admission = turn(),
  onEvent: (event: AgentEvent) => void = () => {},
  mode: RuntimePermissionState['mode'] = 'auto-review',
  url?: string,
) {
  return authorizeToolPermission(
    {
      decision: {
        toolCall: {
          type: 'toolCall',
          id: 'call',
          name: 'admission-flow',
          arguments: url ? { target: url, offset: 42 } : { command: 'git status' },
        },
        tool: url ? { spec: {}, effects: { network: { url: 'target' } } } : { spec: { shellCommand: 'command' } },
      },
      approval: {
        agentId: 'general',
        sessionId: 'session',
        turnId: 'turn',
        toolCallId: 'call',
        toolName: 'admission-flow',
        context: { sessionId: 'session', turnId: 'turn' },
        onEvent,
      },
      review: { reviewPermission: reviewer, admission },
      assertLive: vi.fn(),
    } as unknown as Parameters<typeof authorizeToolPermission>[0],
    { mode, revision: 1 },
    new AbortController().signal,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  evaluate.mockReturnValue({ action: 'auto_review', risk: 'medium', reason: 'Change', temporaryPathRoots: [] });
});

describe('auto-review admission', () => {
  it('admits a recognized operation, with every host fact holding, by rule and with no model request', async () => {
    assessment = {
      coverage: 'covered',
      facts: [
        { check: 'authorized', state: 'holds', basis: 'Covered.' },
        { check: 'target-matches', state: 'holds', basis: 'Same target.' },
        { check: 'rollback-available', state: 'holds', basis: 'Revertible.' },
      ],
    };
    const reviewer = vi.fn<PermissionReviewer>();
    await expect(flow(reviewer)).resolves.toMatchObject({ action: 'auto_review' });
    expect(reviewer).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ decidedBy: 'auto-review', reviewMethod: 'rule', verdict: 'allow', approved: true }),
    );
  });

  it.each(['default', 'auto-review'] as const)(
    'rechecks a granted operation under the execution claim in %s',
    async (mode) => {
      evaluate.mockReturnValue({
        action: 'auto_review',
        operation: 'rd.example.change',
        requiresHostChecks: true,
        risk: 'medium',
        temporaryPathRoots: [],
      });
      assessment = {
        coverage: 'covered',
        facts: [{ check: 'prior-reverted', state: 'holds', basis: 'Replay restored.' }],
      };
      const reviewer = vi.fn<PermissionReviewer>();
      const permit = await flow(reviewer, turn(), undefined, mode);
      expect(permit.recheckHostFacts).toBeTypeOf('function');
      expect(permit.recheckHostFacts).not.toThrow();
      assessment.facts[0] = {
        check: 'prior-reverted',
        state: 'fails',
        basis: 'Revert the earlier change first.',
      };
      expect(permit.recheckHostFacts).toThrow('Revert the earlier change first.');
      expect(reviewer).not.toHaveBeenCalled();
      expect(audit.record).toHaveBeenLastCalledWith(
        expect.objectContaining({ tool: 'admission-flow', operation: 'rd.example.change', approved: false }),
      );
    },
  );

  it('preserves a user floor on the tool and refuses an unmet guard before a card can be answered', async () => {
    evaluate.mockReturnValue({
      action: 'ask_user',
      operation: 'rd.example.change',
      requiresHostChecks: true,
      risk: 'high',
      temporaryPathRoots: [],
      reason: 'Confirm stage=ps.',
    });
    const cards: AgentEvent[] = [];
    let approved = true;
    const answer = (event: AgentEvent) => {
      if (event.type !== 'approval.requested') return;
      cards.push(event);
      const payload = event.payload as { approvalId: string };
      queueMicrotask(() =>
        agentToolApprovalRequestService.answer({
          sessionId: 'session',
          turnId: 'turn',
          approvalId: payload.approvalId,
          approved,
        }),
      );
    };
    assessment = {
      coverage: 'covered',
      facts: [{ check: 'target-matches', state: 'holds', basis: 'Matching target.' }],
    };
    await flow(vi.fn(), turn(), answer);
    expect(cards[0]?.payload).toMatchObject({ toolName: 'admission-flow', reason: 'Confirm stage=ps.' });
    approved = false;
    await expect(flow(vi.fn(), turn(), answer)).rejects.toThrow('User denied this tool call. Confirm stage=ps.');
    expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({ decidedBy: 'user', approved: false }));
    assessment.facts[0] = { check: 'prior-reverted', state: 'fails', basis: 'Revert the earlier change first.' };
    await expect(flow(vi.fn(), turn(), answer, 'default')).rejects.toMatchObject({
      details: {
        code: 'TOOL_PERMISSION_DENIED',
        failedChecks: [{ check: 'prior-reverted', remedy: 'agent' }],
        exits: ['satisfy-host-checks'],
        reason: expect.stringContaining('Revert the earlier change first.'),
      },
    });
    expect(cards).toHaveLength(2);
  });

  it('refuses a failing host fact by rule and names it, with no model request', async () => {
    assessment = {
      coverage: 'covered',
      facts: [
        { check: 'authorized', state: 'holds', basis: 'Covered.' },
        { check: 'source-bound', state: 'fails', basis: 'Unbound.' },
      ],
    };
    const reviewer = vi.fn<PermissionReviewer>();
    const refusal = await flow(reviewer).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ToolPermissionDenied);
    expect((refusal as ToolPermissionDenied).details).toMatchObject({
      failedChecks: [{ check: 'source-bound', remedy: 'agent' }],
    });
    expect(reviewer).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ decidedBy: 'auto-review', reviewMethod: 'rule', verdict: 'deny' }),
    );
  });

  it('limits a host program review to its workspace and does not resample an unchanged refusal', async () => {
    assessment = { coverage: 'uncovered', facts: [{ check: 'identity-current', state: 'holds', basis: 'Held.' }] };
    const reviewer = vi.fn<PermissionReviewer>(async () => ({
      verdict: 'deny',
      failedChecks: ['authorized'],
      reason: 'Outside the request.',
    }));
    const admission = turn();
    await expect(flow(reviewer, admission)).rejects.toBeInstanceOf(ToolPermissionDenied);
    expect(reviewer.mock.calls[0]?.[0]).toMatchObject({ facts: { workspaceRoot: null } });
    await expect(flow(reviewer, admission)).rejects.toBeInstanceOf(ToolPermissionDenied);
    expect(reviewer).toHaveBeenCalledOnce();
  });

  it('reviews each successful destination anew and reuses only an unchanged refusal', async () => {
    assessment = null;
    const admission = turn();
    const reviewer = vi
      .fn<PermissionReviewer>()
      .mockResolvedValue({ verdict: 'allow', failedChecks: [], reason: 'Public.' });
    const events: AgentEvent[] = [];
    const request = (url: string) => flow(reviewer, admission, (event) => events.push(event), 'auto-review', url);
    const first = 'https://a.test/docs';
    const second = 'https://a.test/reference';
    await request(first);
    await request(first);
    reviewer.mockResolvedValue({ verdict: 'deny', failedChecks: ['effects-bounded'], reason: 'Payload.' });
    await expect(request(second)).rejects.toBeInstanceOf(ToolPermissionDenied);
    await expect(request(second)).rejects.toBeInstanceOf(ToolPermissionDenied);
    expect(reviewer.mock.calls.map(([action]) => action)).toEqual([{ url: first }, { url: first }, { url: second }]);
    expect(JSON.stringify(events)).not.toContain('https://a.test');
  });

  describe('when the review cannot decide', () => {
    const undecidable = vi.fn<PermissionReviewer>(async () => ({
      verdict: 'undecidable',
      failedChecks: ['baseline-recorded'],
      reason: 'The baseline cannot be established from text.',
    }));
    const answering = (approved: boolean, cards: AgentEvent[]) => (event: AgentEvent) => {
      if (event.type !== 'approval.requested') return;
      const payload = event.payload as { approvalId: string; reviewer?: string };
      if (payload.reviewer === 'auto_review') return;
      cards.push(event);
      queueMicrotask(() =>
        agentToolApprovalRequestService.answer({
          sessionId: 'session',
          turnId: 'turn',
          approvalId: payload.approvalId,
          approved,
        }),
      );
    };
    beforeEach(() => {
      assessment = { coverage: 'uncovered', facts: [{ check: 'identity-current', state: 'holds', basis: 'Held.' }] };
    });

    it('asks the user exactly once, naming what it could not establish, and runs the approved call', async () => {
      const cards: AgentEvent[] = [];
      await expect(flow(undecidable, turn(), answering(true, cards))).resolves.toMatchObject({ action: 'auto_review' });
      expect(cards).toHaveLength(1);
      expect(cards[0]?.payload).toMatchObject({
        reason: 'The baseline cannot be established from text.',
        escalatedFrom: { reviewer: 'auto_review', reviewMethod: 'model', failedChecks: ['baseline-recorded'] },
      });
      expect(audit.record.mock.calls.map(([record]) => [record.decidedBy, record.verdict])).toEqual([
        ['auto-review', 'undecidable'],
        ['user', undefined],
      ]);
      expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({ escalatedFrom: 'auto-review' }));
    });

    it("keeps the user's refusal final: the same call is refused again without another card or review", async () => {
      const cards: AgentEvent[] = [];
      const admission = turn();
      await expect(flow(undecidable, admission, answering(false, cards))).rejects.toThrow(
        'User denied this tool call. The baseline cannot be established from text.',
      );
      assessment = { coverage: 'uncovered', facts: [{ check: 'source-bound', state: 'holds', basis: 'Changed.' }] };
      await expect(flow(undecidable, admission, answering(true, cards))).rejects.toBeInstanceOf(ToolPermissionDenied);
      expect(cards).toHaveLength(1);
      expect(undecidable).toHaveBeenCalledOnce();
    });
  });
});
