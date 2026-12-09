import type { enPresentation } from '../en/presentation';

export const zhPresentation: Record<keyof typeof enPresentation, string> = {
  'presentation.copyImage': '复制为图片',
  'presentation.copied': '已复制为图片',
  'presentation.copyFailed': '未能复制这一块。',
  'presentation.copyTooTall': '这一块大于可见区域，无法复制为一张图片。',
  'presentation.unreadable': '证据不可读',
  'presentation.schematic': '示意图',
  'presentation.category': '类别',
  'presentation.phase.baseline': '基线',
  'presentation.phase.variant': '变体',
  'presentation.phase.restored': '恢复',
  'presentation.compare': '{before} → {after}',
  'presentation.before': '之前',
  'presentation.after': '之后',
  'presentation.unchanged': '不变',
  'presentation.askFailed': '问题没有发出。',
  'presentation.askNeedsGeneral': '切换到 General 后可用。',
  'presentation.surface': '界面',
  'presentation.surfaceChanged': '这个界面在回答写下后被改动过，不再显示。',
  'presentation.surfaceUnreadable': '这个界面无法读取。',
};
