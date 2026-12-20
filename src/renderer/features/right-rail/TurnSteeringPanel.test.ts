// @vitest-environment happy-dom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { TurnSteeringPanel } from './TurnSteeringPanel';

vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('../../hooks/useElectronApi', () => ({ useElectronApi: () => null }));
vi.mock('../../stores/conversationStore', () => ({
  useConversationStore: (select: (state: { conversationMessages: unknown[] }) => unknown) =>
    select({ conversationMessages: [] }),
}));

it('with no turn to steer, outlines the input and its send button above the sentence, with no live controls', () => {
  const document = new DOMParser().parseFromString(
    renderToStaticMarkup(createElement(TurnSteeringPanel, { sessionId: 'session' })),
    'text/html',
  );
  const ghost = document.querySelector('.turn-steering-idle-state .turn-steering-ghost')!;
  expect(ghost.getAttribute('aria-hidden')).toBe('true');
  expect(ghost.querySelector('.turn-steering-ghost-field')).not.toBeNull();
  expect(ghost.querySelector('.turn-steering-ghost-send')).not.toBeNull();
  expect(document.querySelector('.turn-steering-idle')?.textContent).toBe('control.rightRail.steering.empty');
  expect(document.querySelector('textarea, button, form')).toBeNull();
});
