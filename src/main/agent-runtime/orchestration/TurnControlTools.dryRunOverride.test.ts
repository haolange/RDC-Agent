import { describe, expect, it, vi } from 'vitest';
import { createTurnCompletionTool } from './TurnControlTools';
import { TurnCoordinator } from './TurnCoordinator';

describe('turn_complete dryRun and userOverride', () => {
  it('evaluates readiness on dryRun without mutating turn state or spending closing review', async () => {
    const coordinator = new TurnCoordinator();
    const handle = await coordinator.beginTurn({ sessionKey: 's-dry', turnId: 'turn-1' });
    const decide = vi.fn();
    const noteDeclaration = vi.fn(() => false);
    handle.closingReview = {
      reviews: () => true,
      decide,
      noteDeclaration,
      noteRefusedDeclaration: vi.fn(),
      noteUnreviewedDeclaration: vi.fn(),
      pendingObligation: () => undefined,
      acceptedIsCurrent: async () => true,
      noteConditionsChanged: vi.fn(),
      pausedForUser: false,
      pauseNotice: () => '',
      terminalFailure: null,
    };
    handle.completionReadinessGaps = vi.fn(async (_decl, { preview }) => {
      expect(preview).toBe(true);
      return [
        { id: 'g-1', code: 'MISSION_COMPLETION_DENIED' as const, reason: 'missing verifier', fix: 'run verifier' },
      ];
    });

    const tool = createTurnCompletionTool(handle);
    const result = await tool.execute('call-dry', { disposition: 'completed', dryRun: true });
    expect(decide).not.toHaveBeenCalled();
    expect(noteDeclaration).not.toHaveBeenCalled();
    expect(handle.completionDeclaration).toBeNull();
    expect(result.details).toMatchObject({
      dryRun: true,
      ready: false,
      gaps: [expect.objectContaining({ id: 'g-1' })],
    });
    coordinator.endTurn(handle);
  });

  it('rejects forged userOverride and rejects completed disposition with userOverride', async () => {
    const coordinator = new TurnCoordinator();
    const handle = await coordinator.beginTurn({ sessionKey: 's-override', turnId: 'turn-2' });
    handle.verifyUserOverrideMessage = (id) => (id === 'msg-real' ? '停下来按现状结束吧' : null);

    const tool = createTurnCompletionTool(handle);
    await expect(
      tool.execute('call-bad-disp', {
        disposition: 'completed',
        userOverride: { userMessageId: 'msg-real', reason: 'user said stop' },
      }),
    ).rejects.toMatchObject({ code: 'TURN_COMPLETION_INVALID' });

    await expect(
      tool.execute('call-forged', {
        disposition: 'blocked',
        userOverride: { userMessageId: 'msg-fake', reason: 'invented' },
      }),
    ).rejects.toMatchObject({ code: 'TURN_COMPLETION_INVALID' });

    const valid = await tool.execute('call-ok', {
      disposition: 'blocked',
      userOverride: { userMessageId: 'msg-real', reason: 'User asked to accept current partial state' },
    });
    expect(valid.details).toMatchObject({ disposition: 'blocked' });
    expect(handle.completionDeclaration?.userOverride).toEqual({
      userMessageId: 'msg-real',
      reason: 'User asked to accept current partial state',
      verifiedUserMessage: '停下来按现状结束吧',
    });
    coordinator.endTurn(handle);
  });
});
