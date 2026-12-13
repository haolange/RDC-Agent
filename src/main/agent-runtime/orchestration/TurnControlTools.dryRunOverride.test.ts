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

    handle.eligibleUserOverrideMessages = () => [{ userMessageId: 'msg-dry', excerpt: '按现状收口', createdAt: 2_500 }];
    const tool = createTurnCompletionTool(handle);
    const result = await tool.execute('call-dry', { disposition: 'completed', dryRun: true });
    expect(decide).not.toHaveBeenCalled();
    expect(noteDeclaration).not.toHaveBeenCalled();
    expect(handle.completionDeclaration).toBeNull();
    expect(result.details).toMatchObject({
      dryRun: true,
      ready: false,
      gaps: [expect.objectContaining({ id: 'g-1' })],
      eligibleUserOverrideMessages: [{ userMessageId: 'msg-dry', excerpt: '按现状收口', createdAt: 2_500 }],
    });
    coordinator.endTurn(handle);
  });

  it('rejects forged userOverride and rejects completed disposition with userOverride', async () => {
    const coordinator = new TurnCoordinator();
    const handle = await coordinator.beginTurn({ sessionKey: 's-override', turnId: 'turn-2' });
    handle.verifyUserOverrideMessage = (id) => (id === 'msg-real' ? '停下来按现状结束吧' : null);
    handle.eligibleUserOverrideMessages = () => [
      { userMessageId: 'msg-real', excerpt: '停下来按现状结束吧', createdAt: 1_000 },
    ];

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

    await expect(
      tool.execute('call-forged-listing', {
        disposition: 'blocked',
        userOverride: { userMessageId: 'msg-fake', reason: 'invented' },
      }),
    ).rejects.toThrow('Messages that can be referenced:\n- msg-real: "停下来按现状结束吧"');

    await expect(
      tool.execute('call-non-waivable', {
        disposition: 'partial',
        userOverride: {
          userMessageId: 'msg-real',
          reason: 'skip everything',
          waivedChecks: ['sandbox:bypass'],
        },
      }),
    ).rejects.toMatchObject({ code: 'TURN_COMPLETION_INVALID' });

    const valid = await tool.execute('call-ok', {
      disposition: 'blocked',
      userOverride: {
        reason: 'User asked to accept current partial state',
        waivedChecks: ['independent_verifier'],
      },
    });
    expect(valid.details).toMatchObject({
      disposition: 'blocked',
      userOverride: {
        userMessageId: 'msg-real',
        reason: 'User asked to accept current partial state',
        waivedChecks: ['independent_verifier'],
      },
    });
    expect(handle.completionDeclaration?.userOverride).toEqual({
      userMessageId: 'msg-real',
      reason: 'User asked to accept current partial state',
      waivedChecks: ['independent_verifier'],
      verifiedUserMessage: '停下来按现状结束吧',
    });
    coordinator.endTurn(handle);
  });

  it('serializes structured result outputs and no longer accepts cancelled as a declaration', async () => {
    const coordinator = new TurnCoordinator();
    const handle = await coordinator.beginTurn({ sessionKey: 's-outputs', turnId: 'turn-3' });
    const tool = createTurnCompletionTool(handle);
    await tool.execute('call-outputs', {
      disposition: 'completed',
      result: {
        summary: 'Done',
        outputs: { findings: { ids: ['a', 'b'] }, note: 'plain' },
        counterevidence: [],
        unresolved: [],
        scope: 'fixture',
        sideEffects: [],
        recoveryState: [],
      },
    });
    expect(handle.completionDeclaration?.result?.outputs).toEqual({ findings: '{"ids":["a","b"]}', note: 'plain' });
    expect(JSON.stringify(tool.parameters)).not.toContain('cancelled');
    await expect(tool.execute('call-cancelled', { disposition: 'cancelled' })).rejects.toThrow(
      'use completed, partial, blocked or budget_paused',
    );
    coordinator.endTurn(handle);
  });
});
