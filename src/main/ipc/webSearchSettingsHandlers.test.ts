import { describe, expect, it, vi } from 'vitest';

const secrets = vi.hoisted(() => ({ deleteSecret: vi.fn() }));
vi.mock('../settings/settings-core/SecretStorageService', () => ({ secretStorageService: secrets }));
vi.mock('../settings/settings-core/SettingsService', () => ({ settingsService: {} }));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));

import { dropRemovedWebSearchKeys } from './webSearchSettingsHandlers';

describe('web search keys', () => {
  it('removes the stored key of every row the new list drops, default rows included', () => {
    const tavily = { id: 'tavily-work', kind: 'tavily' as const, label: 'Tavily', enabled: true };
    dropRemovedWebSearchKeys(undefined, { services: [tavily] });
    expect(secrets.deleteSecret.mock.calls.map(([ref]) => ref)).toEqual([
      'web-search:exa:api-key',
      'web-search:parallel:api-key',
      'web-search:web-page:api-key',
    ]);
    secrets.deleteSecret.mockClear();
    dropRemovedWebSearchKeys({ services: [tavily] }, { services: [tavily] });
    expect(secrets.deleteSecret).not.toHaveBeenCalled();
  });
});
