import { expect, it } from 'vitest';
import { localizedTranslator } from '../../i18n/messages';
import { buildWorkProcessPresentation } from './workProcessTracePresentation';
import { toolHeadline } from './workProcessHeadline';
import type { ConversationToolCall, ConversationWorkBlock } from '@shared/types/conversation';
import type { WorkProcessRow } from './workProcessTypes';

const t = localizedTranslator('zh-CN');
const now = 1_700_000_000_000;

const fetchCall = (
  id: string,
  url: string,
  title: string,
  startedAt: number,
  completedAt: number,
): ConversationToolCall => ({
  id,
  toolName: 'web_fetch',
  status: 'complete',
  argsPreview: JSON.stringify({ url }),
  resultPreview: JSON.stringify({
    ok: true,
    data: { content: [], details: { kind: 'fetch', url, status: 200, bytes: 10, title } },
  }),
  startedAt,
  executionStartedAt: startedAt,
  completedAt,
});

const searchCall = (id: string, urls: string[]): ConversationToolCall => ({
  id,
  toolName: 'web_search',
  status: 'complete',
  argsPreview: JSON.stringify({ query: 'vkcube' }),
  resultPreview: JSON.stringify({
    ok: true,
    data: {
      content: [],
      details: {
        kind: 'search',
        query: 'vkcube',
        results: urls.map((url) => ({ url, title: url })),
      },
    },
  }),
  startedAt: now,
  executionStartedAt: now,
  completedAt: now + 5,
});

const turn = (id: string, toolCalls: ConversationToolCall[]): ConversationWorkBlock => ({
  id,
  kind: 'llm_turn',
  title: 'LLM turn',
  status: 'complete',
  startedAt: now,
  completedAt: now + 100,
  result: { status: 'complete', toolCallIds: toolCalls.map((call) => call.id) },
  items: [],
  toolCalls,
});

const flatten = (rows: WorkProcessRow[]): WorkProcessRow[] =>
  rows.flatMap((row) =>
    row.type === 'section' ? flatten(row.visibleSteps) : row.type === 'webGroup' ? [row, ...row.members] : [row],
  );

it('joins reads across steps into one card that spans their whole time, and marks the results they opened', () => {
  const presentation = buildWorkProcessPresentation(
    {
      status: 'complete',
      updatedAt: now + 200,
      blocks: [
        turn('search', [searchCall('s', ['https://www.khronos.org/vulkan/', 'https://example.com/unread'])]),
        turn('read-a', [fetchCall('a', 'https://khronos.org/vulkan', 'Vulkan', now + 10, now + 40)]),
        turn('read-b', [fetchCall('b', 'https://renderdoc.org/docs', 'RenderDoc Docs', now + 50, now + 1_250)]),
      ],
    },
    t,
  );
  const rows = flatten(presentation.rows);
  const group = rows.find((row) => row.type === 'webGroup');
  expect(group?.type === 'webGroup' && group.pages.map((page) => page.domain)).toEqual([
    'khronos.org',
    'renderdoc.org',
  ]);
  expect(group?.type === 'webGroup' && group.duration).toBe('1.2秒');
  const search = rows.find((row) => row.type === 'tool' && row.toolName === 'web_search');
  expect(search?.type === 'tool' && toolHeadline(search, t)).toBe('2 个来源 · “vkcube”');
  expect(search?.type === 'tool' && search.webPages?.map((page) => page.read)).toEqual([true, false]);
});

it('titles a card with what was done to what', () => {
  const presentation = buildWorkProcessPresentation(
    {
      status: 'complete',
      updatedAt: now + 50,
      blocks: [
        turn('one', [
          fetchCall('a', 'https://platform.claude.com/models', 'Models overview', now, now + 20),
          searchCall('s', []),
        ]),
      ],
    },
    t,
  );
  const tools = flatten(presentation.rows).filter(
    (row): row is Extract<WorkProcessRow, { type: 'tool' }> => row.type === 'tool',
  );
  expect(tools.map((row) => toolHeadline(row, t))).toEqual(['已浏览', '搜索「vkcube」']);
});

it('keeps the child web approval actionable but never reports an allowed relay as another read', () => {
  const relay: ConversationToolCall = {
    id: 'proxy',
    toolName: 'web_fetch',
    status: 'complete',
    startedAt: now,
    delegatedRequest: { executionId: 'exec', childSessionId: 'child', turnId: 'turn', toolCallId: 'read' },
    approval: { approvalId: 'review', status: 'approved' },
  };
  const rows = flatten(
    buildWorkProcessPresentation(
      {
        status: 'running',
        updatedAt: now,
        blocks: [
          turn('one', [
            relay,
            { ...relay, id: 'query', toolName: 'web_search' },
            { ...relay, id: 'denied', status: 'error', approval: { approvalId: 'no', status: 'rejected' } },
            { ...relay, id: 'waiting', status: 'running', approval: { approvalId: 'pending', status: 'pending' } },
          ]),
        ],
      },
      t,
    ).rows,
  );
  expect(rows.filter((r) => r.type === 'tool').map((r) => r.id)).toEqual(['denied', 'waiting']);
});

it('groups approved reads across steps, retaining receipts and marking only successful sources read', () => {
  const url = 'https://example.org/empty';
  const ok = {
    ...fetchCall('a', 'https://example.org/ok', 'Loaded', now, now + 10),
    approval: { approvalId: 'approved', status: 'approved' as const },
  };
  const empty: ConversationToolCall = {
    ...ok,
    id: 'b',
    argsPreview: JSON.stringify({ url }),
    status: 'error',
    error: 'no content',
    resultPreview: JSON.stringify({ ok: false, error: { details: { code: 'WEB_SOURCE_EMPTY' } } }),
  };
  const rows = flatten(
    buildWorkProcessPresentation(
      {
        status: 'complete',
        updatedAt: now + 30,
        blocks: [turn('a', [searchCall('search', ['https://example.org/ok', url]), ok]), turn('b', [empty])],
      },
      t,
    ).rows,
  );
  expect(rows.find((r) => r.type === 'webGroup')).toMatchObject({
    status: 'complete',
    pages: [{ state: 'done' }, { state: 'failed', failure: '网页没有返回正文。' }],
    members: [{ approval: { status: 'approved' } }, { approval: { status: 'approved' } }],
  });
  expect(rows.find((r) => r.id === 'search')).toMatchObject({ webPages: [{ read: true }, { read: false }] });
});

it('does not combine an unresolved review with running or finished reads', () => {
  const a = fetchCall('a', 'https://example.org/a', 'A', now, now + 10);
  const rows = flatten(
    buildWorkProcessPresentation(
      {
        status: 'running',
        updatedAt: now,
        blocks: [
          turn('step', [
            a,
            { ...a, id: 'pending', status: 'running', approval: { approvalId: 'r', status: 'pending' } },
            { ...a, id: 'c', status: 'running', resultPreview: undefined },
          ]),
        ],
      },
      t,
    ).rows,
  );
  expect(rows.some((r) => r.type === 'webGroup')).toBe(false);
  expect(rows.find((r) => r.id === 'c')).toMatchObject({ webPages: [{ state: 'pending', domain: 'example.org' }] });
});
