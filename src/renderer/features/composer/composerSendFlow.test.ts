// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest';
import { conversationTurnIds } from '@shared/conversation/conversationTurnIds';
import { useConversationStore } from '../../stores/conversationStore';
import { useProjectStore } from '../../stores/projectStore';
import {
  restoreLastSentIfCurrentSession,
  useComposerSessionContextStore as context,
} from '../../stores/composerSessionContextStore';
import { inspectHandoffCommit } from './composerHandoffSend';
import { sendComposerConversationTurn } from './composerSendFlow';
const mock = vi.hoisted(() => ({ configure: vi.fn(), apply: vi.fn(), persist: vi.fn() }));
vi.mock('../../stores/conversationConfigurationCommit', () => ({
  buildConversationConfigurationCommit: mock.configure,
}));
vi.mock('../../hooks/useComposerEffectiveModel', () => ({ readComposerEffectiveModel: () => null }));
vi.mock('./sessionModelOverride', () => ({ persistComposerDraftToSession: mock.persist }));
vi.mock('../../stores/conversationSendApply', () => ({ applyConversationTurnResult: mock.apply }));
const send = vi.fn();
const history = vi.fn();
const prompt = vi.fn();
const attachments = vi.fn();
const skills = vi.fn();
function options(preserveDraft = true): Parameters<typeof sendComposerConversationTurn>[0] {
  return {
    electronAPI: {
      settings: { getEffectiveCatalog: vi.fn() },
      conversation: { sendMessage: send, getHistory: history },
    } as never,
    trimmed: 'confirmed handoff prompt',
    pendingAttachments: [],
    pendingSkillIds: [],
    currentProject: { projectId: 'p' } as never,
    currentSession: { sessionId: 's', projectId: 'p' } as never,
    currentRun: null,
    selectedAgentId: 'general',
    selectedDeviceEntry: undefined,
    preserveDraft,
    setPromptValue: prompt,
    setPendingAttachments: attachments,
    setPendingSkillIds: skills,
    setConversationMessages: useConversationStore.getState().setConversationMessages,
    upsertConversationMessages: useConversationStore.getState().upsertConversationMessages,
    setBranchState: vi.fn(),
    setSessions: vi.fn(),
    setCurrentRun: vi.fn(),
    turnControls: { reasoningLevel: 'high', maxContextMode: false, fastModel: false },
    t: (key: string) => key,
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  mock.configure.mockResolvedValue({ configurationCommit: { agentId: 'general' } });
  mock.apply.mockResolvedValue(undefined);
  context.setState({ activeTurn: null, lastSent: null });
  useConversationStore.getState().setConversationMessages([]);
  useProjectStore.setState({ currentProject: { projectId: 'p' } as never, currentSessionId: 's' });
  send.mockResolvedValue({
    status: 'accepted',
    preparedContext: null,
    turn: { userMessage: { turnId: 't', sessionId: 's' }, assistantDraftMessage: { sessionId: 's' } },
  });
  history.mockResolvedValue({ messages: [] });
});

it('marks a surface prompt as generated from its first visible message through to dispatch', async () => {
  send.mockImplementationOnce(async (request) => {
    const userMessage = useConversationStore.getState().allConversationMessages.find((entry) => entry.role === 'user');
    expect(userMessage).toMatchObject({ content: request.message, inputSource: 'host' });
    return {
      status: 'accepted',
      preparedContext: null,
      turn: { userMessage: { turnId: 't', sessionId: 's' }, assistantDraftMessage: { sessionId: 's' } },
    };
  });
  const result = await sendComposerConversationTurn({ ...options(), inputSource: 'host' });
  expect(result.status).toBe('accepted');
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ inputSource: 'host' }));
});

it.each(['accepted', 'rejected', 'cancelled'])(
  'preserves the existing draft, attachments and skills on %s',
  async (status) => {
    if (status !== 'accepted')
      send.mockResolvedValue({
        status: 'rejected',
        error: { code: status === 'cancelled' ? 'REQUEST_CANCELLED' : 'DENIED', message: 'Denied' },
      });
    const result = await sendComposerConversationTurn(options());
    expect(result.status).toBe(status);
    expect(prompt).not.toHaveBeenCalled();
    expect(attachments).not.toHaveBeenCalled();
    expect(skills).not.toHaveBeenCalled();
    expect(mock.persist).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'general',
        message: 'confirmed handoff prompt',
        attachments: [],
        preloadSkillIds: [],
      }),
    );
  },
);
it('restores ordinary failed submissions through the original draft path', async () => {
  send.mockResolvedValue({ status: 'rejected', error: { code: 'DENIED', message: 'Denied' } });
  await sendComposerConversationTurn(options(false));
  expect(prompt.mock.calls).toEqual([[''], ['confirmed handoff prompt']]);
});
it('does not turn post-acceptance projection failure into a retryable rejection', async () => {
  mock.apply.mockRejectedValueOnce(new Error('projection unavailable'));
  expect((await sendComposerConversationTurn(options())).status).toBe('accepted');
  expect(send).toHaveBeenCalledTimes(1);
});
it('checks history after an ambiguous transport error and never resends', async () => {
  send.mockRejectedValue(new Error('connection reset'));
  let result = await sendComposerConversationTurn(options());
  expect(result.status).toBe('unknown');
  history.mockResolvedValue({ messages: [{ role: 'user', requestId: result.requestId }] });
  result = await inspectHandoffCommit(options().electronAPI.conversation, 's', result.requestId);
  expect(result.status).toBe('accepted');
  expect(send).toHaveBeenCalledTimes(1);
});
it('only exposes retry for a confirmed pre-dispatch failure', async () => {
  mock.configure.mockRejectedValueOnce(new Error('save failed'));
  expect((await sendComposerConversationTurn(options(false))).status).toBe('rejected');
  expect(send).not.toHaveBeenCalled();
});
it("sends a handoff on the session's committed configuration, freezing none of its own", async () => {
  await sendComposerConversationTurn(options());
  expect(mock.configure).not.toHaveBeenCalled();
  expect(send.mock.calls[0]![0]).not.toHaveProperty('configurationCommit');
  await sendComposerConversationTurn(options(false));
  expect(send.mock.calls[1]![0]).toMatchObject({ configurationCommit: { agentId: 'general' } });
});
it('does not restore the handoff payload into the composer when Stop revokes preparation', () => {
  context.getState().setLastSent({
    sessionId: 's',
    projectId: 'p',
    prompt: 'handoff',
    attachments: [],
    skillIds: [],
    preserveDraft: true,
  });
  expect(restoreLastSentIfCurrentSession('s', prompt)).toBe(true);
  expect(prompt).not.toHaveBeenCalled();
});
it("shows the send under main's ids and keeps those messages once main accepts, removing them only when refused", async () => {
  const ids = () => useConversationStore.getState().allConversationMessages.map((message) => message.id);
  const accepted = await sendComposerConversationTurn(options(false));
  const { userMessageId, assistantMessageId } = conversationTurnIds(accepted.requestId);
  expect(send.mock.calls[0]![0]).toMatchObject({ requestId: accepted.requestId });
  expect(ids()).toEqual([userMessageId, assistantMessageId]);

  send.mockResolvedValue({ status: 'rejected', error: { code: 'DENIED', message: 'Denied' } });
  const refused = await sendComposerConversationTurn(options(false));
  expect(refused.status).toBe('rejected');
  expect(ids()).toEqual([userMessageId, assistantMessageId]);
});
