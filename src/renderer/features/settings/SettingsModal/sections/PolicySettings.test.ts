import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { PolicySettings } from './PolicySettings';
import { CustomPermissionPage, CustomPermissionSummary } from './CustomPermissionFields';
import { useCustomPermissionDraft } from './useCustomPermissionDraft';
import type { PermissionRuleGroup } from './customPermissionRules';

const saveRules = vi.hoisted(() => vi.fn());

vi.mock('../../../../i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: { percent?: number }) => (params?.percent === undefined ? key : `${params.percent}%`),
  }),
}));
vi.mock('./RuntimeScopePanel', () => ({
  RuntimeScopePanel: ({ scope }: { scope: string }) =>
    React.createElement('div', { 'data-testid': 'policy-resources', 'data-scope': scope }),
}));
vi.mock('../../../../stores/appSettingsStore', () => ({
  useAppSettingsStore: (selector: (state: unknown) => unknown) =>
    selector({
      settings: {
        agentRuntime: {
          context: { compactionThresholdPercent: 80 },
          permissions: { readableRoots: [], writableRoots: [], allowedCommandPrefixes: [], deniedCommandPrefixes: [] },
        },
      },
      setCompactionThresholdPercent: vi.fn(),
      setCustomPermissionRules: saveRules,
    }),
}));

describe('policy page composition', () => {
  const RulesHarness: React.FC<{ group: PermissionRuleGroup }> = ({ group }) => {
    const draft = useCustomPermissionDraft();
    return React.createElement(
      React.Fragment,
      null,
      React.createElement(CustomPermissionSummary, { draft, onOpen: () => {} }),
      React.createElement(CustomPermissionPage, { group, draft, onBack: () => {} }),
    );
  };

  it('keeps typed spaces until save, then stores one trimmed entry per rule row', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    saveRules.mockResolvedValue(undefined);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(React.createElement(RulesHarness, { group: 'commands' })));
      expect(host.textContent).toContain('settings.permissionRules.empty');
      const addRule = host.querySelector<HTMLButtonElement>('[data-testid="settings-permission-rule-add"]')!;
      const type = async (field: HTMLInputElement, value: string) =>
        act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
          field.dispatchEvent(new Event('input', { bubbles: true }));
        });
      await act(async () => addRule.click());
      const first = host.querySelector<HTMLInputElement>('.settings-permission-rule-value')!;
      expect(document.activeElement).toBe(first);
      await type(first, 'git ');
      expect(first.value).toBe('git ');
      await type(first, 'git status ');
      await act(async () => addRule.click());
      const second = host.querySelectorAll<HTMLInputElement>('.settings-permission-rule-value')[1]!;
      await type(second, '  git diff');
      await act(async () => addRule.click());
      expect(host.querySelectorAll('[data-testid="settings-permission-rule"]')).toHaveLength(3);
      await act(async () =>
        host.querySelector<HTMLButtonElement>('[data-testid="settings-permission-rule-save"]')!.click(),
      );
      expect(saveRules).toHaveBeenCalledWith({
        readableRoots: [],
        writableRoots: [],
        allowedCommandPrefixes: ['git status', 'git diff'],
        deniedCommandPrefixes: [],
      });
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it('opens a rule group from its summary row', () => {
    const html = renderToStaticMarkup(
      React.createElement(PolicySettings, {
        overview: null,
        scope: 'user',
        onScopeChange: () => {},
        onChanged: () => {},
      }),
    );
    expect(html).toContain('data-testid="settings-permission-open-files"');
    expect(html).toContain('data-testid="settings-permission-open-commands"');
    expect(html).toContain('settings.permissionRules.none');
    // Rules are edited on the group page, never as text areas on the policy page.
    expect(html).not.toContain('<textarea');
  });

  it.each(['user', 'project'] as const)('renders one %s resource panel before independent global settings', (scope) => {
    const html = renderToStaticMarkup(
      React.createElement(PolicySettings, { overview: null, scope, onScopeChange: () => {}, onChanged: () => {} }),
    );
    expect(html.match(/data-testid="policy-resources"/g)).toHaveLength(1);
    expect(html).toContain(`data-scope="${scope}"`);
    expect(html.indexOf('policy-resources')).toBeLessThan(html.indexOf('settings.globalRuntimeSettings'));
    // The threshold's scope note sits behind the field's help tip instead of a line under it.
    expect(html).toContain('aria-label="settings.compactionThreshold"');
    expect(html).not.toContain('settings-help-text');
    expect(html).toContain('80');
  });
});
