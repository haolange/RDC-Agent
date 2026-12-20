import type { TranslationKey } from '../../../i18n';
import type { SettingsSection } from './types';

export interface SettingsSearchEntry {
  id: string;
  section: SettingsSection;
  titleKey: TranslationKey;
  keywords: string[];
  target: string;
}

export const SETTINGS_SEARCH_INDEX: SettingsSearchEntry[] = [
  {
    id: 'general',
    section: 'general',
    titleKey: 'settings.general',
    keywords: ['general', 'profile', 'account', '通用', '资料', '账号'],
    target: 'general',
  },
  {
    id: 'language',
    section: 'general',
    titleKey: 'userMenu.language',
    keywords: ['language', 'locale', 'chinese', 'english', '语言', '中文', '英文'],
    target: 'language',
  },
  {
    id: 'work-process-expansion',
    section: 'general',
    titleKey: 'settings.workProcessExpansion',
    keywords: ['working', 'work process', 'steps', 'expand', 'collapse', '工作过程', '步骤', '展开', '折叠'],
    target: 'work-process-expansion',
  },
  {
    id: 'personalization',
    section: 'general',
    titleKey: 'settings.globalInstructions',
    keywords: ['instructions', 'personalization', '个性化', '指令'],
    target: 'personalization',
  },
  {
    id: 'crash-files',
    section: 'general',
    titleKey: 'settings.crashFiles',
    keywords: ['crash', 'minidump', 'dump', 'report', '崩溃', '转储', '报告'],
    target: 'crash-files',
  },
  {
    id: 'request-snapshots',
    section: 'general',
    titleKey: 'settings.requestSnapshots',
    keywords: [
      'request',
      'snapshot',
      'storage',
      'disk',
      'space',
      'context',
      '请求',
      '快照',
      '存储',
      '磁盘',
      '空间',
      '上下文',
    ],
    target: 'request-snapshots',
  },
  {
    id: 'performance-diagnostics',
    section: 'general',
    titleKey: 'settings.performanceDiagnostics',
    keywords: ['performance', 'diagnostics', 'stall', 'lag', 'memory', 'disk', '性能', '诊断', '卡顿', '内存', '磁盘'],
    target: 'performance-diagnostics',
  },
  {
    id: 'appearance',
    section: 'appearance',
    titleKey: 'settings.appearance',
    keywords: ['theme', 'appearance', '外观', '主题'],
    target: 'appearance',
  },
  {
    id: 'font-scale',
    section: 'appearance',
    titleKey: 'userMenu.fontScale',
    keywords: ['font', 'scale', 'size', '字体', '字号'],
    target: 'font-scale',
  },
  {
    id: 'models',
    section: 'models',
    titleKey: 'settings.models',
    keywords: ['models', 'providers', 'llm', '模型', '供应商'],
    target: 'models',
  },
  {
    id: 'default-models',
    section: 'models',
    titleKey: 'settings.defaultModelsTitle',
    keywords: [
      'default model',
      'review model',
      'closing review',
      'routing',
      '默认模型',
      '审查模型',
      '收尾复核',
      '分工',
    ],
    target: 'default-models',
  },
  {
    id: 'agents',
    section: 'agents',
    titleKey: 'settings.agentManifestTitle',
    keywords: ['agents', 'manifest', 'profile', '代理', '清单'],
    target: 'agents',
  },
  {
    id: 'skills',
    section: 'skills',
    titleKey: 'settings.skills',
    keywords: ['skills', 'skill', '技能'],
    target: 'skills',
  },
  {
    id: 'tools',
    section: 'tools',
    titleKey: 'settings.toolsAndExtensions',
    keywords: ['tools', 'mcp', 'cli', 'shell', 'pwsh', 'powershell', '工具', '扩展', '终端'],
    target: 'tools',
  },
  {
    id: 'agent-shell',
    section: 'tools',
    titleKey: 'settings.shellTitle',
    keywords: ['shell', 'pwsh', 'powershell', 'bash', 'zsh', 'terminal', '终端', '命令'],
    target: 'agent-shell',
  },
  {
    id: 'code-interpreter',
    section: 'tools',
    titleKey: 'settings.codeInterpreterTitle',
    keywords: ['interpreter', 'python', 'code', 'env', '解释器', '环境变量'],
    target: 'code-interpreter',
  },
  {
    id: 'web-search',
    section: 'tools',
    titleKey: 'settings.webSearchTitle',
    keywords: ['web search', 'search', 'exa', 'tavily', 'brave', 'api key', '联网', '搜索', '网页搜索'],
    target: 'web-search',
  },
  {
    id: 'hooks',
    section: 'hooks',
    titleKey: 'settings.hooks',
    keywords: ['hooks', 'hook', '钩子'],
    target: 'hooks',
  },
  {
    id: 'policy',
    section: 'policy',
    titleKey: 'settings.policy',
    keywords: ['policy', 'permissions', '策略', '权限'],
    target: 'policy',
  },
  {
    id: 'compaction',
    section: 'policy',
    titleKey: 'settings.compactionThreshold',
    keywords: ['compaction', 'context', 'threshold', '压缩', '阈值', '上下文'],
    target: 'compaction',
  },
];

export function matchSettingsSearchEntries(
  query: string,
  titleOf: (key: TranslationKey) => string,
): SettingsSearchEntry[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];
  return SETTINGS_SEARCH_INDEX.filter((entry) => {
    const haystack = [titleOf(entry.titleKey), entry.section, ...entry.keywords].join(' ').toLowerCase();
    return haystack.includes(normalized);
  });
}
