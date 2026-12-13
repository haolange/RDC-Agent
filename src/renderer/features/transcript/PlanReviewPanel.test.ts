// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { ConversationPlanReview } from '@shared/types/planReview';

const markdown = [
  '# 地面阴影条纹从哪次写入开始',
  '',
  '## 打算怎么查',
  '先读阴影 pass 前后的同一区域读数。',
  '',
  '## Execution references',
  '- 前置读数 `session://tool-outputs/shadow-before.json`',
  '',
  '## Investigation execution contract',
  '',
  '```json',
  '{"mission":"debugger"}',
  '```',
].join('\n');

vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('../../hooks/useElectronApi', () => ({ useElectronApi: () => ({}) }));
vi.mock('../../lib/useModalFocus', () => ({ useModalFocus: () => undefined }));
vi.mock('../../lib/overlayStack', () => ({
  useOverlayLayer: () => ({ layerId: 'layer' }),
  isStackedOverlayLayer: () => false,
}));
vi.mock('../../lib/useReadingPanelGeometry', () => ({
  useReadingPanelGeometry: () => ({ ready: true, anchored: true, style: {} }),
}));
vi.mock('../../stores/projectStore', () => ({
  useProjectStore: (select: (state: unknown) => unknown) => select({ currentSessionId: 's' }),
}));
vi.mock('../../stores/planReviewStore', () => ({
  usePlanReviewStore: (select: (state: unknown) => unknown) => select({ bySession: {} }),
}));
vi.mock('../../patterns/Markdown/MessageMarkdown', () => ({
  MessageMarkdown: ({ content }: { content: string }) => createElement('div', { 'data-markdown': true }, content),
}));
const actions = {
  readPlan: async () => ({ markdown }),
  copyPlan: vi.fn(),
  saveToProject: vi.fn(),
  exportPlan: vi.fn(),
};
vi.mock('./usePlanReviewActions', () => ({ usePlanReviewActions: () => actions }));

it('shows the reader-facing body and keeps the execution appendix collapsed', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { PlanReviewPanel } = await import('./PlanReviewPanel');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onClose = () => undefined;
  const plan = {
    planId: 'p',
    revision: 1,
    uri: 'session://plans/plan.md',
    hash: 'h',
    title: 'Plan',
    summary: [],
    sections: [],
    status: 'awaiting',
    handoffOptions: [],
  } as ConversationPlanReview;
  try {
    await act(async () =>
      root.render(createElement(PlanReviewPanel, { open: true, onExited: onClose, plan, onClose })),
    );
    await act(async () => undefined);
    const panel = document.querySelector('[data-testid="plan-review-panel"]')!;
    const [body, references] = [...panel.querySelectorAll('[data-markdown]')].map((node) => node.textContent ?? '');
    expect(body).toContain('先读阴影 pass 前后的同一区域读数');
    expect(body).not.toContain('shadow-before.json');
    const appendix = panel.querySelector<HTMLDetailsElement>('[data-testid="plan-appendix"]')!;
    expect(appendix.open).toBe(false);
    expect(appendix.querySelector('summary')?.textContent).toBe('chat.planReviewExecutionReferences');
    expect(references).toContain('shadow-before.json');
    expect(references).toContain('### Investigation execution contract');
    expect(references).not.toContain('Execution references');
    for (const label of ['chat.planReviewExport', 'chat.planReviewSave', 'chat.planReviewCopy']) {
      expect(panel.querySelector(`[aria-label="${label}"]`)?.getAttribute('data-tooltip')).toBe(label);
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
