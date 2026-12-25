// @vitest-environment happy-dom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { TurnSteeringPanel } from './TurnSteeringPanel';

vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('../../hooks/useElectronApi', () => ({ useElectronApi: () => null }));
const messages: unknown[] = [];
vi.mock('../../patterns/context-panel/contextPanelHost', () => ({
  useToolLabel: () => (id: string) => id,
  useContextAgentName: () => (id: string) => id,
}));
vi.mock('../../stores/conversationStore', () => ({
  useConversationStore: (select: (state: { conversationMessages: unknown[] }) => unknown) =>
    select({ conversationMessages: messages }),
}));

it('with no turn to steer, shows a quiet collaboration state, with no live controls', () => {
  const document = new DOMParser().parseFromString(
    renderToStaticMarkup(createElement(TurnSteeringPanel, { sessionId: 'session' })),
    'text/html',
  );
  expect(document.querySelector('.steering-mark')?.getAttribute('aria-hidden')).toBe('true');
  expect(document.body.textContent).toBe('control.rightRail.steering.empty');
  expect(document.querySelector('textarea, button, form')).toBeNull();
});

it('distinguishes parallel assignments with the same agent and omits finished calls', () => {
  messages.push({
    sessionId: 'session',
    role: 'assistant',
    status: 'streaming',
    workTrace: {
      blocks: [
        {
          kind: 'llm_turn',
          toolCalls: ['running', 'pending', 'complete'].map((status, i) => ({
            id: String(i),
            status,
            toolName: 'subagent',
            delegation: { profile: 'General', task: ['Pixels. Read the supplied report.', 'Bandwidth', 'Finished'][i] },
          })),
        },
      ],
    },
  });
  try {
    const html = renderToStaticMarkup(createElement(TurnSteeringPanel, { sessionId: 'session' }));
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect(doc.body.textContent).toContain('Pixels.');
    expect(doc.body.textContent).not.toContain('Read the supplied report.');
    expect(html).toContain('Bandwidth');
    expect(html).toContain('chat.subagentQueued');
    expect(html).not.toContain('Finished');
  } finally {
    messages.length = 0;
  }
});

it('shows the waiting state until a question is answered', () => {
  messages.push({
    sessionId: 'session',
    role: 'assistant',
    status: 'streaming',
    workTrace: {
      blocks: [
        {
          kind: 'approval',
          toolCalls: [
            { id: 'ask', toolName: 'ask_user', status: 'running', userInputQuestions: [{ question: 'FPS?' }] },
          ],
        },
      ],
    },
  });
  try {
    const html = renderToStaticMarkup(createElement(TurnSteeringPanel, { sessionId: 'session' }));
    expect(html).toContain('chat.workProcessUserAnswerPending');
    expect(html).not.toContain('chat.workProcessHeadlineRunning');
  } finally {
    messages.length = 0;
  }
});
