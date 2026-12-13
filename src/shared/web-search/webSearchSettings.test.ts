import { describe, expect, it } from 'vitest';
import { DEFAULT_TOOLING } from '@shared/constants/appSettingsDefaults';
import { mergeToolingPatch } from '@shared/utils/settingsPatch';
import { defaultWebSearchServices, effectiveWebSearchServices, webSearchSecretRef } from './webSearchSettings';
import { WebSearchSettingsSchema } from './webSearchSettingsSchema';

describe('web search settings', () => {
  it('starts with the keyless services in catalog order until the user edits the list', () => {
    expect(defaultWebSearchServices().map((entry) => [entry.id, entry.enabled])).toEqual([
      ['exa', true],
      ['parallel', true],
      ['web-page', true],
    ]);
    expect(effectiveWebSearchServices(undefined)).toEqual(defaultWebSearchServices());
    const edited = {
      services: [{ id: 'tavily-work', kind: 'tavily' as const, label: 'Tavily · work', enabled: true }],
    };
    expect(effectiveWebSearchServices(edited)).toEqual(edited.services);
    expect(webSearchSecretRef('tavily-work')).toBe('web-search:tavily-work:api-key');
  });

  it('keeps several rows of one service and refuses duplicate ids, unknown services and an empty list', () => {
    const row = (id: string, kind = 'tavily') => ({ id, kind, label: id, enabled: true });
    expect(WebSearchSettingsSchema.safeParse({ services: [row('tavily-a'), row('tavily-b')] }).success).toBe(true);
    for (const services of [[row('same'), row('same')], [row('x', 'bing-api')], [], [row('Bad Id')]])
      expect(WebSearchSettingsSchema.safeParse({ services }).success).toBe(false);
  });

  it('replaces the whole list on a patch and leaves it absent when the patch does not touch it', () => {
    expect(mergeToolingPatch(DEFAULT_TOOLING, { shell: { executable: 'pwsh' } }).webSearch).toBeUndefined();
    const webSearch = { services: [{ id: 'brave', kind: 'brave' as const, label: 'Brave', enabled: false }] };
    const merged = mergeToolingPatch(DEFAULT_TOOLING, { webSearch });
    expect(merged.webSearch).toEqual(webSearch);
    expect(mergeToolingPatch(merged, { shell: { executable: 'bash' } }).webSearch).toEqual(webSearch);
  });
});
