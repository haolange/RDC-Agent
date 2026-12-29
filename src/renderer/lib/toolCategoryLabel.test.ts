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
  const reason = `Policy requires approval for rdc. RDC tool access: execute. ${tool}.`;
  expect(toolCategoryLabel(tool, zh)).toBe(chinese);
  expect(toolCategoryLabel(tool, en)).toBe(english);
  expect(formatToolApprovalReason(reason, zh)).toBe('当前策略要求你批准「' + chinese + '」。');
  expect(formatToolApprovalReason(reason, en)).toBe('Your policy requires approval for “' + english + '”.');
});

it('keeps the exact paths and event on the localized operation approval', () => {
  const reason =
    'RDC tool access: execute. rd.texture.save_png.\nEvent: 42\nAccess protected path: D:/source/.env\nReplace existing file: D:/view out/frame.png';
  expect(formatToolApprovalReason(reason, localizedTranslator('zh-CN'))).toBe(
    '允许本次操作「RDC · save png（texture）」吗？ 事件 42 访问受保护路径 D:/source/.env 覆盖已有文件 D:/view out/frame.png',
  );
  expect(formatToolApprovalReason(reason, localizedTranslator('en'))).toBe(
    'Allow “RDC · save png (texture)” once? Event 42 Access protected path D:/source/.env Replace existing file D:/view out/frame.png',
  );
  expect(formatToolApprovalReason('RDC tool access: mutate. capture_restore.', localizedTranslator('zh-CN'))).toBe(
    '允许本次操作「恢复回放位置」吗？',
  );
});
