import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ListColumn } from './ListColumn';

vi.mock('../../../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('../parts/KnowledgeFilters', () => ({ KnowledgeFilters: () => null }));

describe('Knowledge list empty actions', () => {
  it.each([
    [[], '', 'knowledgeCenter.emptyNoSpaces'],
    [[{}], '', 'knowledgeCenter.emptyNoCards'],
    [[{}], 'missing', 'knowledgeCenter.emptyNoHits'],
  ])('explains an empty list and offers import only where the cards would be', (spaces, searchQuery, reason) => {
    const state = {
      spaces,
      searchQuery,
      viewMode: 'cards',
      index: { cardCount: 0 },
      hits: [],
      loadingQuery: false,
      loadingOverview: false,
      setSearchQuery: vi.fn(),
      pack: null,
      page: {},
    } as unknown as Parameters<typeof ListColumn>[0]['state'];
    const html = renderToStaticMarkup(
      createElement(ListColumn, {
        state,
        inbox: null,
        candidateHasSession: false,
        onImport: vi.fn(),
        onRebuildIndex: vi.fn(),
      }),
    );
    expect(html).toContain(reason);
    expect(html.includes('knowledge-center-empty-import')).toBe(reason === 'knowledgeCenter.emptyNoCards');
    expect(html).toContain('knowledge-center-search');
  });

  it('explains review once for a queue containing multiple candidates', () => {
    const state = {
      spaces: [{}],
      viewMode: 'candidates',
      hits: [],
      searchQuery: '',
      page: {},
    } as unknown as Parameters<typeof ListColumn>[0]['state'];
    const inbox: NonNullable<Parameters<typeof ListColumn>[0]['inbox']> = {
      candidates: ['First', 'Second'].map((title) => ({
        candidateId: title,
        sessionId: 'session',
        source: 'explicit-user-intent',
        createdAt: '2026-01-01',
        card: {
          cardId: title,
          title,
          body: '',
          spaceId: 'user',
          relativePath: `${title}.md`,
          type: 'fact',
          lifecycle: 'candidate',
          scope: {},
          relations: [],
        },
      })),
    };
    const html = renderToStaticMarkup(
      createElement(ListColumn, {
        state,
        inbox,
        candidateHasSession: true,
        onImport: vi.fn(),
        onRebuildIndex: vi.fn(),
      }),
    );
    expect(html).toContain('knowledgeCenter.candidatesHint');
    expect(html).toContain('knowledge-candidate-First');
    expect(html).toContain('knowledge-candidate-Second');
    expect(html).not.toContain('knowledgeCenter.pendingReview');
  });

  it('shows pending and failed candidate reads without an empty-queue message', () => {
    const state = { spaces: [{}], viewMode: 'candidates', searchQuery: '' } as unknown as Parameters<
      typeof ListColumn
    >[0]['state'];
    const render = (inboxError?: string) =>
      renderToStaticMarkup(
        createElement(ListColumn, {
          state,
          inbox: null,
          candidateHasSession: true,
          inboxError,
          onImport: vi.fn(),
          onRebuildIndex: vi.fn(),
        }),
      );
    expect(render()).toContain('aria-label="knowledgeCenter.loading"');
    const failed = render('Unavailable');
    expect(failed).toContain('app.error.loadFailed');
    expect(failed).not.toContain('knowledgeCenter.emptyNoViewData');
  });
});
