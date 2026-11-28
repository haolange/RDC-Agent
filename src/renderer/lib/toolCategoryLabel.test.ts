import { expect, it } from 'vitest';
import { localizedTranslator } from '../i18n/messages';
import { toolCategoryLabel } from './toolCategoryLabel';
import { formatToolApprovalReason } from './toolApprovalText';

it('identifies the exact RenderDoc action on an approval card in both locales', () => {
  expect(toolCategoryLabel('rd.shader.edit_and_replace', localizedTranslator('zh-CN'))).toBe(
    'RDC · edit and replace（shader）',
  );
  expect(toolCategoryLabel('rd.texture.save_png', localizedTranslator('en'))).toBe('RDC · save png (texture)');
});

it.each([
  ['rdc_tool.tools.search', '搜索 RenderDoc 工具目录', 'Search the RenderDoc catalog'],
  ['rdc_tool.tools.describe', '查看 RenderDoc 操作说明', 'Describe a RenderDoc operation'],
  ['rdc_tool.tools.list', '列出 RenderDoc 操作', 'List RenderDoc operations'],
] as const)('names the discovery action and its policy approval in both locales for %s', (tool, chinese, english) => {
  const zh = localizedTranslator('zh-CN');
  const en = localizedTranslator('en');
  const reason = `Policy requires approval for ${tool}. Read the frozen RDC catalog.`;
  expect(toolCategoryLabel(tool, zh)).toBe(chinese);
  expect(toolCategoryLabel(tool, en)).toBe(english);
  expect(formatToolApprovalReason(reason, zh)).toBe('当前策略要求你批准读取 RenderDoc 工具目录。');
  expect(formatToolApprovalReason(reason, en)).toBe('Your policy requires approval to read the RenderDoc catalog.');
});
