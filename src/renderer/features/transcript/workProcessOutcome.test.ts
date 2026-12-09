import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { localizedTranslator } from '../../i18n/messages';
import { createToolRowForPresentation } from './workProcessToolRows';
import { ToolOutcomeSummary } from './ToolOutcomeSummary';
import { buildWorkProcessPresentation } from './workProcessTracePresentation';

const t = localizedTranslator('zh-CN');

const disclosure = vi.hoisted(() => ({ open: false }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t }) }));
vi.mock('./ScopedWorkDisclosure', () => ({ useScopedWorkDisclosure: () => [disclosure.open, () => undefined] }));
const render = (outcome: NonNullable<ReturnType<typeof project>['outcome']>, open = false) => {
  disclosure.open = open;
  return renderToStaticMarkup(createElement(ToolOutcomeSummary, { outcome, scopeKey: 'row' }));
};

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
      expect(row.diagnostics).toContainEqual(
        expect.objectContaining({ value: expect.stringContaining('sha256:receipt') }),
      );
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
    'presents recorded disposition %s from the receipt rather than the invocation',
    (disposition) => {
      expect(project('turn_complete', { disposition }, undefined).outcome).toBeUndefined();
      expect(project('turn_complete', {}, { disposition }).outcome).toEqual({ type: 'completion', disposition });
    },
  );
  it.each([true, false])('keeps dry-run readiness %s out of delivery and off the raw-results surface', (ready) => {
    const row = project(
      'turn_complete',
      { disposition: 'completed' },
      {
        disposition: 'completed',
        dryRun: true,
        ready,
        eligibleUserOverrideMessages: [{ userMessageId: 'internal-id' }],
      },
    );
    expect(row.verb).toBe(t(ready ? 'chat.toolOutcomeReadinessReady' : 'chat.toolOutcomeReadinessGaps'));
    expect(row.outcome).toEqual({ type: 'completionCheck', ready });
    expect(row.previewLines).toEqual([]);
    expect(row.diagnostics).toContainEqual(expect.objectContaining({ value: expect.stringContaining('internal-id') }));
  });
  it('leads with the summary and the first gap something blocks, keeping every gap in full behind one disclosure', () => {
    const optional = {
      gap: 'Polish the wording',
      attempted: 'Nothing yet',
      blocker: 'not_required',
      resumeWhen: 'Never',
    };
    const item = {
      gap: 'Which draw covers the candidate region',
      attempted: 'Pixel history at two points',
      blocker: 'external',
      resumeWhen: 'The device reconnects',
    };
    const row = project(
      'turn_complete',
      { disposition: 'partial' },
      {
        disposition: 'partial',
        summary: 'The halo comes from the bloom pass.',
        unresolved: [optional, item, { gap: 'malformed', blocker: 'none' }],
      },
    );
    expect(row.outcome).toEqual({
      type: 'completion',
      disposition: 'partial',
      summary: 'The halo comes from the bloom pass.',
      unresolved: [optional, item],
    });
    const folded = render(row.outcome!);
    expect(row.verb).toBe(t('chat.toolOutcomeCompletion.partial'));
    expect(folded).toContain('The halo comes from the bloom pass.');
    expect(folded).toContain('Which draw covers the candidate region');
    expect(folded).toContain(
      `${t('chat.toolOutcomeBlocker.external')} · ${t('chat.toolOutcomeMoreGaps', { count: 1 })}`,
    );
    expect(folded).toContain(t('chat.toolOutcomeAllGaps', { count: 2 }));
    expect(folded).not.toContain('Polish the wording');
    expect(folded).not.toContain(item.attempted);
    expect(folded).not.toContain('malformed');

    const opened = render(row.outcome!, true);
    expect(opened).toContain('Polish the wording');
    expect(opened).toContain(t('chat.toolOutcomeAttempted', { attempted: item.attempted }));
    expect(opened).toContain(t('chat.toolOutcomeResumeWhen', { resumeWhen: item.resumeWhen }));
  });
  it('shows a short declaration in full, with no disclosure', () => {
    const row = project(
      'turn_complete',
      { disposition: 'completed' },
      {
        disposition: 'completed',
        summary: 'Root cause confirmed.',
        closingReview: { verdict: 'accept', reused: false },
      },
    );
    const html = render(row.outcome!);
    expect(html).toContain('Root cause confirmed.');
    expect(html).not.toContain('aria-expanded');
  });
  it('reads a closing-review verdict as the row verb, leading with its basis when the model wrote no summary', () => {
    const rejected = project(
      'turn_complete',
      { disposition: 'completed' },
      {
        disposition: 'completed',
        summary: 'Unaccepted completion proposal',
        closingReview: {
          verdict: 'reject',
          basis: '归档里还有原图和读取记录，可以离线核对来源。',
          action: { kind: 'investigate', instruction: '把原图和读取记录交给 Verifier 核对。' },
          reused: false,
        },
      },
    );
    expect(rejected.verb).toBe(t('chat.toolOutcomeClosingReview.reject'));
    const folded = render(rejected.outcome!);
    expect(folded).not.toContain('Unaccepted completion proposal');
    expect(folded).not.toContain(t('chat.toolOutcomeCompletion.completed'));
    expect(folded).toContain('归档里还有原图和读取记录');
    expect(folded).toContain(t('chat.toolOutcomeReviewBasis'));
    expect(folded).not.toContain('把原图和读取记录交给 Verifier 核对。');
    const next = t('chat.toolOutcomeClosingReviewNext', { action: '把原图和读取记录交给 Verifier 核对。' });
    expect(render(rejected.outcome!, true)).toContain(next);
    expect(folded).not.toContain('sha256');

    const unavailable = project(
      'turn_complete',
      { disposition: 'completed' },
      {
        disposition: 'completed',
        closingReview: { verdict: 'unavailable', reused: false, errorCode: 'CLOSING_REVIEW_TIMEOUT' },
      },
    );
    expect(unavailable.verb).toBe(t('chat.toolOutcomeClosingReview.unavailable'));
    expect(render(unavailable.outcome!)).toContain(t('errors.CLOSING_REVIEW_TIMEOUT'));

    const reused = project(
      'turn_complete',
      { disposition: 'partial' },
      { disposition: 'partial', closingReview: { verdict: 'accept', basis: '获准的检查已用尽。', reused: true } },
    );
    expect(reused.verb).toBe(t('chat.toolOutcomeCompletion.partial'));
    expect(render(reused.outcome!, true)).toContain(t('chat.toolOutcomeClosingReviewReused'));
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
  it('folds a reused verdict into its original row while keeping a fresh review separate', () => {
    const presentation = buildWorkProcessPresentation(
      {
        status: 'complete',
        updatedAt: 10,
        blocks: [false, true, false].map((reused, index) => ({
          id: `loop-${index}`,
          kind: 'llm_turn',
          title: 'Check delivery',
          status: 'complete',
          startedAt: index,
          completedAt: index + 1,
          toolCalls: [
            {
              id: `review-${index}`,
              toolName: 'turn_complete',
              status: 'complete',
              startedAt: index,
              completedAt: index + 1,
              resultPreview: JSON.stringify({
                details: {
                  disposition: 'completed',
                  closingReview: { verdict: 'reject', basis: 'Check the original image.', reused },
                },
              }),
            },
          ],
        })),
      },
      t,
    );
    const attempts = presentation.rows.flatMap((row) => (row.type === 'section' ? row.visibleSteps : []));
    expect(attempts.map((row) => row.id)).toEqual(['review-0', 'review-2']);
    expect(attempts[0]).toMatchObject({
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ value: expect.stringContaining('"reused":false') }),
        expect.objectContaining({ value: expect.stringContaining('"reused":true') }),
      ]),
    });
  });
  it('preserves the full search count instead of counting sampled names', () => {
    expect(
      project('tool_search', {}, { total: 20, matches: [{ name: 'subagent' }, { name: 'background_join' }] }).outcome,
    ).toEqual({ type: 'toolSearch', count: 20, names: ['subagent', 'background_join'] });
  });
});
