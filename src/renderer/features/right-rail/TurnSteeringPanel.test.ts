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

it('with no turn to steer, shows a quiet collaboration state, with no live controls', () => {
  const document = new DOMParser().parseFromString(
    renderToStaticMarkup(createElement(TurnSteeringPanel, { sessionId: 'session' })),
    'text/html',
  );
  expect(document.querySelector('.steering-mark')?.getAttribute('aria-hidden')).toBe('true');
  expect(document.body.textContent).toBe('control.rightRail.steering.empty');
  expect(document.querySelector('textarea, button, form')).toBeNull();
});
