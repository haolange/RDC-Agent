// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { ConversationPlanReview } from '@shared/types/planReview';

vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('../../patterns/Markdown/MessageMarkdown', () => ({
  MessageMarkdown: ({ content }: { content: string }) => createElement('div', { 'data-markdown': true }, content),
}));
const planMarkdown = '# Find the stripe\n\nRead the shadow pass before and after.\n\n## Execution references\n- Task';
const readPlan = vi.fn(async () => ({ markdown: planMarkdown }));
const copyPlan = vi.fn(async () => true);
const saveToProject = vi.fn(async () => true);
const exportPlan = vi.fn(async () => true);
vi.mock('./usePlanReviewActions', () => ({
  usePlanReviewActions: () => ({ readPlan, copyPlan, saveToProject, exportPlan }),
}));

const plan = {
  planId: 'p',
  revision: 2,
  uri: 'session://plans/plan.md',
  hash: 'h',
  title: 'Find the stripe',
  summary: ['Read the shadow pass'],
  sections: [],
  handoffOptions: [],
  status: 'approved',
} as ConversationPlanReview;

it('opens the approved plan in place with its verified text, and folds it again', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { PlanReplyCard } = await import('./PlanReplyCard');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const toggle = () => host.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
  try {
    await act(async () => root.render(createElement(PlanReplyCard, { plan, sessionId: 's' })));
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(readPlan).not.toHaveBeenCalled();

    await act(async () => host.querySelector<HTMLElement>('[data-testid="plan-reply-card"]')!.click());
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(readPlan).toHaveBeenCalledWith({
      sessionId: 's',
      planId: 'p',
      revision: 2,
      uri: 'session://plans/plan.md',
      expectedHash: 'h',
    });
    expect(host.textContent).toContain('Read the shadow pass before and after.');
    expect(host.textContent).not.toContain('Execution references');
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    const fold = host.querySelector<HTMLButtonElement>('.plan-reply-card__fold')!;
    fold.focus();
    await act(async () => fold.click());
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(toggle());
    expect(host.querySelector('[data-testid="plan-appendix"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('keeps document actions off the folded card, and copying the opened plan leaves it open', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { PlanReplyCard } = await import('./PlanReplyCard');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const action = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  try {
    await act(async () => root.render(createElement(PlanReplyCard, { plan, sessionId: 's' })));
    expect(action('chat.planReviewExport')).toBeNull();
    expect(action('chat.planReviewSave')).toBeNull();
    expect(action('chat.planReviewCopy')).toBeNull();

    await act(async () => host.querySelector<HTMLElement>('[data-testid="plan-reply-card"]')!.click());
    expect(host.querySelector('button[aria-expanded]')!.getAttribute('aria-expanded')).toBe('true');
    const copy = action('chat.planReviewCopy');
    expect(copy?.getAttribute('data-tooltip')).toBe('chat.planReviewCopy');
    expect(action('chat.planReviewExport')?.getAttribute('data-tooltip')).toBe('chat.planReviewExport');
    expect(action('chat.planReviewSave')?.getAttribute('data-tooltip')).toBe('chat.planReviewSave');

    await act(async () => copy!.click());
    expect(copyPlan).toHaveBeenCalledWith(planMarkdown);
    expect(host.querySelector('button[aria-expanded]')!.getAttribute('aria-expanded')).toBe('true');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('keeps the excerpt during a read and ignores a response after folding', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { PlanReplyCard } = await import('./PlanReplyCard');
  const host = document.createElement('div');
  const root = createRoot(host);
  let finish!: (value: { markdown: string }) => void;
  readPlan.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  try {
    await act(async () => root.render(createElement(PlanReplyCard, { plan, sessionId: 'late' })));
    const toggle = host.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    const preview = host.querySelector('.plan-card__preview');
    expect(preview).not.toBeNull();
    await act(async () => toggle.click());
    expect(host.querySelector('.plan-card__preview')).toBe(preview);
    expect(host.querySelector('.plan-document')).toBeNull();
    expect(host.querySelector('[aria-busy="true"]')).not.toBeNull();
    await act(async () => toggle.click());
    await act(async () => finish({ markdown: planMarkdown }));
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelector('.plan-card__preview')).toBe(preview);
    expect(host.querySelector('.plan-document')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
