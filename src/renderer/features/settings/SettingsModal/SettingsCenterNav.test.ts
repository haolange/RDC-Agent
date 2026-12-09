// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SettingsCenterNav } from './SettingsCenterNav';
vi.mock('../../../i18n', () => ({
  useI18n: () => ({ t: (key: string) => (key === 'settings.appearance' ? 'Appearance' : key) }),
}));

it('moves through results with the arrow keys and opens a provider found by name with Enter', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const openOllama = vi.fn();
  const selectSection = vi.fn();
  try {
    await act(async () =>
      root.render(
        createElement(SettingsCenterNav, {
          sections: [
            { id: 'general', label: 'General' },
            { id: 'appearance', label: 'Appearance' },
            { id: 'models', label: 'Models' },
          ],
          activeSection: 'general',
          onSelectSection: selectSection,
          providers: [
            { id: 'ollama', label: 'Ollama', open: openOllama },
            { id: 'openai', label: 'OpenAI', open: vi.fn() },
          ],
        }),
      ),
    );
    const input = host.querySelector<HTMLInputElement>(
      '[data-testid="settings-nav-search"] input, input[data-testid="settings-nav-search"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    const search = (query: string) =>
      act(async () => {
        setter.call(input, query);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    const options = () => [...host.querySelectorAll('[role="option"]')];
    await search('theme');
    expect(options().map((option) => option.textContent)).toEqual(['Appearance']);
    await search('llama');
    expect(options().map((option) => option.textContent)).toEqual(['OllamaModels']);
    expect(input.getAttribute('aria-activedescendant')).toBe(options()[0].id);
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(openOllama).toHaveBeenCalledOnce();
    await search('personalization');
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(selectSection).toHaveBeenCalledWith('general', 'personalization');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
