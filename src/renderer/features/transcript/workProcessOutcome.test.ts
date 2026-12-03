import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { localizedTranslator } from '../../i18n/messages';
import { createToolRowForPresentation } from './workProcessToolRows';
import { ToolOutcomeSummary } from './ToolOutcomeSummary';

const t = localizedTranslator('zh-CN');

vi.mock('../../i18n', () => ({ useI18n: () => ({ t }) }));

const project = (
  toolName: string,
  args: unknown,
  details: unknown,
  status: 'complete' | 'error' | 'skipped' = 'complete',
) => {
  const resultPreview = JSON.stringify({
    content: [{ type: 'text', text: 'invart-internal\tsha256:receipt' }],
    details,
  });
  const row = createToolRowForPresentation(
    { id: 'test', toolName, status, startedAt: 1, argsPreview: JSON.stringify(args), resultPreview },
    t,
  );
  if (row.type !== 'tool') throw new Error('Expected tool');
  return row;
};

describe('semantic tool summaries', () => {
  it.each(['investigation_read', 'investigation_write'])(
    'uses the returned manifest for %s while retaining the receipt',
    (tool) => {
      const row = project(
        tool,
        { title: 'Requested title', status: 'ready' },
        {
          manifest: { title: 'Saved title', kind: 'checkpoint', status: 'draft' },
          contentHash: 'sha256:receipt',
        },
      );
      expect(row.outcome).toEqual({ type: 'investigation', title: 'Saved title', kind: 'checkpoint', status: 'draft' });
      expect(row.rawLines.join('\n')).toContain('sha256:receipt');
    },
  );
  it('does not invent readiness when only the requested title is available', () => {
    expect(
      project('investigation_write', { title: 'Requested title', kind: 'evidence', status: 'ready' }, undefined)
        .outcome,
    ).toEqual({ type: 'investigation', title: 'Requested title', kind: 'evidence', status: undefined });
  });
  it.each(['error', 'skipped'] as const)('never presents a %s receipt as a successful result', (status) => {
    expect(project('investigation_write', { title: 'Not saved' }, {}, status).outcome).toBeUndefined();
  });
  it.each(['completed', 'partial', 'blocked', 'cancelled', 'budget_paused'])(
    'keeps completion disposition %s independent of tool success',
    (disposition) => {
      expect(project('turn_complete', { disposition }, undefined).outcome).toEqual({ type: 'completion', disposition });
    },
  );
  it('lists the structured remaining work recorded with a completion declaration', () => {
    const item = {
      gap: 'Which draw covers the candidate region',
      attempted: 'Pixel history at two points',
      blocker: 'external',
      resumeWhen: 'The device reconnects',
    };
    const row = project(
      'turn_complete',
      { disposition: 'partial' },
      { disposition: 'partial', unresolved: [item, { gap: 'malformed', blocker: 'none' }] },
    );
    expect(row.outcome).toEqual({ type: 'completion', disposition: 'partial', unresolved: [item] });
    const html = renderToStaticMarkup(createElement(ToolOutcomeSummary, { outcome: row.outcome! }));
    expect(html).toContain('Which draw covers the candidate region');
    expect(html).toContain(t('chat.toolOutcomeBlocker.external'));
    expect(html).toContain(t('chat.toolOutcomeItemDetail', { attempted: item.attempted, resumeWhen: item.resumeWhen }));
    expect(html).not.toContain('malformed');
  });
  it('reads a closing-review verdict as the row verb and shows its basis and next action without references', () => {
    const rejected = project(
      'turn_complete',
      { disposition: 'partial' },
      {
        disposition: 'partial',
        closingReview: {
          verdict: 'reject',
          basis: '归档里还有原图和读取记录，可以离线核对来源。',
          action: { kind: 'investigate', instruction: '把原图和读取记录交给 Verifier 核对。' },
          reused: false,
        },
      },
    );
    expect(rejected.verb).toBe(t('chat.toolOutcomeClosingReview.reject'));
    const html = renderToStaticMarkup(createElement(ToolOutcomeSummary, { outcome: rejected.outcome! }));
    expect(html).toContain(t('chat.toolOutcomeCompletion.partial'));
    expect(html).toContain('归档里还有原图和读取记录');
    expect(html).toContain(t('chat.toolOutcomeClosingReviewNext', { action: '把原图和读取记录交给 Verifier 核对。' }));
    expect(html).not.toContain('sha256');

    const unavailable = project(
      'turn_complete',
      { disposition: 'completed' },
      {
        disposition: 'completed',
        closingReview: { verdict: 'unavailable', reused: false, errorCode: 'CLOSING_REVIEW_TIMEOUT' },
      },
    );
    expect(unavailable.verb).toBe(t('chat.toolOutcomeClosingReview.unavailable'));
    expect(renderToStaticMarkup(createElement(ToolOutcomeSummary, { outcome: unavailable.outcome! }))).toContain(
      t('errors.CLOSING_REVIEW_TIMEOUT'),
    );

    const reused = project(
      'turn_complete',
      { disposition: 'partial' },
      { disposition: 'partial', closingReview: { verdict: 'accept', basis: '获准的检查已用尽。', reused: true } },
    );
    expect(reused.verb).toBe(t('chat.toolOutcomeClosingReview.accept'));
    expect(renderToStaticMarkup(createElement(ToolOutcomeSummary, { outcome: reused.outcome! }))).toContain(
      t('chat.toolOutcomeClosingReviewReused'),
    );
  });

  it('renders the recorded disposition when a long declaration truncates its argument preview', () => {
    const item = {
      gap: 'Missing restored measurement',
      attempted: 'Replayed the variant',
      blocker: 'capability',
      resumeWhen: 'Restore replay access',
    };
    const row = createToolRowForPresentation(
      {
        id: 'long-declaration',
        toolName: 'turn_complete',
        status: 'complete',
        startedAt: 1,
        argsPreview: '{"disposition":"partial","evidenceRefs":[{"uri":"session://',
        resultPreview: JSON.stringify({
          ok: true,
          data: {
            content: [{ type: 'text', text: 'Turn completion recorded: partial.' }],
            details: { disposition: 'partial', unresolved: [item] },
          },
        }),
      },
      t,
    );
    expect(row.type === 'tool' && row.outcome).toEqual({
      type: 'completion',
      disposition: 'partial',
      unresolved: [item],
    });
  });
  it('preserves the full search count instead of counting sampled names', () => {
    expect(
      project('tool_search', {}, { total: 20, matches: [{ name: 'subagent' }, { name: 'background_join' }] }).outcome,
    ).toEqual({ type: 'toolSearch', count: 20, names: ['subagent', 'background_join'] });
  });
});
