import { describe, expect, it } from 'vitest';
import { matchSettingsSearchEntries, SETTINGS_SEARCH_INDEX } from './settingsSearchIndex';
import type { SettingsSection } from './types';

const titles: Record<string, string> = {
  'settings.general': 'General',
  'userMenu.language': 'Language',
  'settings.globalInstructions': 'Global instructions',
  'settings.appearance': 'Appearance',
  'userMenu.fontScale': 'Font scale',
  'settings.models': 'Models',
  'settings.agentManifestTitle': 'Agents',
  'settings.skills': 'Skills',
  'settings.toolsAndExtensions': 'Tools',
  'settings.hooks': 'Hooks',
  'settings.policy': 'Policy',
  'settings.compactionThreshold': 'Compaction threshold',
};

describe('settingsSearchIndex', () => {
  it('covers every settings section at least once', () => {
    const sections = new Set(SETTINGS_SEARCH_INDEX.map((entry) => entry.section));
    const expected: SettingsSection[] = [
      'general',
      'appearance',
      'models',
      'agents',
      'skills',
      'tools',
      'hooks',
      'policy',
    ];
    expect([...sections].sort()).toEqual([...expected].sort());
  });

  it('does not advertise the removed diagnostics surface', () => {
    const titleOf = (key: string) => titles[key] ?? key;
    expect(SETTINGS_SEARCH_INDEX.some((entry) => entry.section === ('workspace' as SettingsSection))).toBe(false);
    expect(SETTINGS_SEARCH_INDEX.some((entry) => entry.id === 'resource-diagnostics')).toBe(false);
    expect(matchSettingsSearchEntries('workspace', titleOf)).toEqual([]);
    expect(matchSettingsSearchEntries('paths', titleOf)).toEqual([]);
    expect(matchSettingsSearchEntries('diagnostics', titleOf).map((entry) => entry.id)).toEqual([
      'performance-diagnostics',
    ]);
  });

  it('matches English and Chinese keywords', () => {
    const titleOf = (key: string) => titles[key] ?? key;
    expect(matchSettingsSearchEntries('language', titleOf).map((entry) => entry.id)).toContain('language');
    expect(matchSettingsSearchEntries('语言', titleOf).map((entry) => entry.id)).toContain('language');
    expect(matchSettingsSearchEntries('压缩', titleOf).map((entry) => entry.id)).toContain('compaction');
    expect(matchSettingsSearchEntries('interpreter', titleOf).map((entry) => entry.id)).toContain('code-interpreter');
    expect(matchSettingsSearchEntries('解释器', titleOf).map((entry) => entry.id)).toContain('code-interpreter');
    expect(matchSettingsSearchEntries('环境变量', titleOf).map((entry) => entry.id)).toContain('code-interpreter');
    expect(matchSettingsSearchEntries('env', titleOf).map((entry) => entry.id)).toContain('code-interpreter');
    expect(matchSettingsSearchEntries('agents', titleOf).map((entry) => entry.section)).toContain('agents');
    expect(matchSettingsSearchEntries('embedding', titleOf).map((entry) => entry.id)).not.toContain('embedding');
    expect(matchSettingsSearchEntries('嵌入', titleOf).map((entry) => entry.id)).not.toContain('embedding');
  });
});
