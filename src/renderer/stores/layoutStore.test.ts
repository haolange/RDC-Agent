import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SIDEBAR_MAX_WIDTH } from '@shared/constants/layout';
import { translate } from '../i18n';
import { useAppSettingsStore } from './appSettingsStore';
import { useNotificationStore } from './notificationStore';
import { useLayoutStore } from './layoutStore';

describe('layoutStore', () => {
  beforeEach(() => {
    useNotificationStore.setState({ notifications: [] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('clamps both docks to the same maximum width', () => {
    useLayoutStore.getState().setLeftSidebarWidth(900);
    useLayoutStore.getState().setRightPanelWidth(900);
    expect(useLayoutStore.getState().leftSidebarWidth).toBe(SIDEBAR_MAX_WIDTH);
    expect(useLayoutStore.getState().rightPanelWidth).toBe(SIDEBAR_MAX_WIDTH);
    expect(SIDEBAR_MAX_WIDTH).toBe(520);
  });

  it('ignores Browser QA settings:patch capability denials without raising an error toast', async () => {
    vi.stubGlobal('window', {
      __RDC_AGENT_BROWSER_APP_BRIDGE__: true,
      electronAPI: {
        settings: {
          patch: vi.fn().mockRejectedValue(new Error('Channel not allowed on browser bridge: settings:patch')),
        },
      },
    });
    await useLayoutStore.getState().persistLayout();
    expect(useNotificationStore.getState().notifications).toEqual([]);
  });

  it('surfaces real desktop layout persistence errors via notify.failure', async () => {
    vi.stubGlobal('window', {
      electronAPI: {
        settings: { patch: vi.fn().mockRejectedValue(new Error('disk full')) },
      },
    });
    await useLayoutStore.getState().persistLayout();
    const language = useAppSettingsStore.getState().settings.appearance.language;
    expect(useNotificationStore.getState().notifications).toMatchObject([
      {
        tone: 'error',
        title: translate(language, 'app.error.saveFailed'),
      },
    ]);
  });
});
