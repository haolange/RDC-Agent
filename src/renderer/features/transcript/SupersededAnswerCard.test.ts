import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { localizedTranslator } from '../../i18n/messages';
import { SupersededAnswerCard } from './SupersededAnswerCard';

const t = localizedTranslator('zh-CN');
vi.mock('../../i18n', () => ({ useI18n: () => ({ t }) }));

it('keeps an unpublished reply folded under its title until opened, and folds it again on request', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(SupersededAnswerCard, { text: '## 结论\n\n过早的整篇报告。' })));
    const toggle = host.querySelector<HTMLButtonElement>('.plan-reply-card__toggle')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(host.textContent).toContain(t('chat.supersededAnswerTitle'));
    expect(host.querySelector('.plan-card__preview')).not.toBeNull();
    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('.plan-card__preview')).toBeNull();
    const fold = [...host.querySelectorAll('button')].find((button) =>
      button.textContent?.includes(t('chat.supersededAnswerCollapse')),
    )!;
    await act(async () => fold.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
