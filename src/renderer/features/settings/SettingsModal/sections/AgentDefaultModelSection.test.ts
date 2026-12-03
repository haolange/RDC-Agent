import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultAppSettings } from '@shared/constants/appSettingsDefaults';
import { translate } from '../../../../i18n/messages';
import { AgentDefaultModelSection } from './AgentDefaultModelSection';
import type { AppSettings } from '@shared/types/settings';

vi.mock('../../../../i18n', () => ({
  useI18n: () => ({
    t: (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) =>
      translate('zh-CN', key, params),
  }),
}));

const zh = (key: Parameters<typeof translate>[1]) => translate('zh-CN', key);

async function renderSection(settings: AppSettings) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const models = {
    modelError: null,
    setDefaultField: vi.fn(),
    setReviewField: vi.fn(),
    setClosingReviewField: vi.fn(),
  };
  await act(async () => root.render(createElement(AgentDefaultModelSection, { settings, modelOptions: [], models })));
  return {
    host,
    dispose: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

describe('AgentDefaultModelSection closing-review row', () => {
  it('shows the closing review as a third route that follows the investigation and warns about its cost', async () => {
    const { host, dispose } = await renderSection(createDefaultAppSettings());
    try {
      const rows = host.querySelectorAll('.settings-agent-defaults-row');
      expect(rows).toHaveLength(3);
      const closing = rows[2]!;
      expect(closing.textContent).toContain(zh('settings.agentClosingReviewModelTitle'));
      expect(closing.querySelector('.settings-field-warning')?.textContent).toBe(
        zh('settings.agentClosingReviewModelCost'),
      );
      expect(closing.textContent).toContain(zh('settings.agentModelFollowExecution'));
      expect(closing.textContent).toContain(zh('settings.agentReasoningFollowExecution'));
      expect(closing.querySelector('[data-testid="settings-agent-closing-review-reasoning-level"]')).not.toBeNull();
    } finally {
      dispose();
    }
  });

  it('offers the model default level once the closing review names its own model', async () => {
    const settings = createDefaultAppSettings();
    settings.agentModels = { ...settings.agentModels, closingReview: { model: 'provider:top' } };
    const { host, dispose } = await renderSection(settings);
    try {
      const closing = host.querySelectorAll('.settings-agent-defaults-row')[2]!;
      expect(closing.textContent).not.toContain(zh('settings.agentReasoningFollowExecution'));
      expect(closing.textContent).toContain(zh('settings.agentReasoningDefault'));
    } finally {
      dispose();
    }
  });
});
