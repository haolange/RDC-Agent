import { describe, expect, it } from 'vitest';
import { localizedTranslator } from '../../i18n/messages';
import { formatDuration } from '../../lib/formatTime';
import { normalizeAssistantMarkdown } from '../../patterns/Markdown/normalizeAssistantMarkdown';
import { normalizeWorkProcessText } from './workProcessFormat';
import { buildWorkProcessPresentation } from './workProcessTracePresentation';
import type { WorkProcessRow } from './workProcessTypes';
import type {
  ConversationTextItem,
  ConversationThinkingItem,
  ConversationThinkingStatus,
  ConversationWorkTrace,
} from '@shared/types/conversation';
import type { ThinkingArtifact } from '@shared/types/reasoning';

const t = localizedTranslator('zh-CN');
const now = 1_700_000_000_000;

const outputRef = (kind: 'thinking' | 'text', displayOrder: number) => ({
  protocol: 'test',
  providerBlockKey: `${kind}-${displayOrder}`,
  contentIndex: displayOrder,
});

const textItem = (
  text: string,
  displayOrder: number,
  overrides: Partial<ConversationTextItem> = {},
): ConversationTextItem => ({
  kind: 'text',
  text,
  phase: 'commentary',
  status: 'complete',
  displayOrder,
  providerOutputRef: outputRef('text', displayOrder),
  ...overrides,
});

const thinkingItem = (
  thinking: ThinkingArtifact,
  displayOrder: number,
  status: ConversationThinkingStatus = 'complete',
): ConversationThinkingItem => ({
  kind: 'thinking',
  thinking,
  status,
  displayOrder,
  providerOutputRef: outputRef('thinking', displayOrder),
});

const summaryThinking = (text: string): ThinkingArtifact => ({
  text,
  kind: 'summary',
  source: 'anthropic-thinking',
  visibility: 'summary',
});

const rawThinking = (text: string): ThinkingArtifact => ({
  text,
  kind: 'raw',
  source: 'openai-compatible-raw',
  visibility: 'raw-collapsed',
});

const opaqueThinking: ThinkingArtifact = {
  kind: 'opaque',
  source: 'openai-responses-encrypted',
  visibility: 'hidden',
};

function flattenRows(rows: readonly WorkProcessRow[]): WorkProcessRow[] {
  return rows.flatMap((row) => (row.type === 'section' ? [row, ...flattenRows(row.steps)] : [row]));
}

function collectVisible(rows: readonly WorkProcessRow[]): string[] {
  return rows.flatMap((row) => {
    if (row.type === 'section') return collectVisible(row.steps);
    if (row.type === 'tool') {
      return [
        row.verb,
        row.toolName,
        row.target,
        row.category,
        row.groupKind,
        row.family,
        row.approval?.verb,
        row.approval?.message,
        ...(row.approval?.metaLines ?? []),
        ...row.previewLines,
      ].filter((value): value is string => Boolean(value));
    }
    if (row.type === 'userInput') {
      return [row.verb, ...row.items.flatMap((item) => [item.prompt, item.answer])].filter((value): value is string =>
        Boolean(value),
      );
    }
    if (row.type === 'diagnostic') return [row.message];
    if (row.type === 'summary') return [row.text];
    if (row.type === 'output') return [row.text];
    if (row.type === 'thinking') return [row.label, row.openByDefault ? row.preview : ''].filter(Boolean);
    return [];
  });
}

function stepsOfType<T extends WorkProcessRow['type']>(
  section: Extract<WorkProcessRow, { type: 'section' }>,
  type: T,
): Array<Extract<WorkProcessRow, { type: T }>> {
  return section.steps.filter((row): row is Extract<WorkProcessRow, { type: T }> => row.type === type);
}

function sectionThinking(section: Extract<WorkProcessRow, { type: 'section' }> | undefined) {
  return section?.steps.find((row): row is Extract<WorkProcessRow, { type: 'thinking' }> => row.type === 'thinking');
}

function occurrences(rows: readonly WorkProcessRow[], text: string): number {
  return (
    JSON.stringify(rows, (key, value: unknown) => (key === 'visibleSteps' ? undefined : value)).split(text).length - 1
  );
}

describe('Work Process behavioral presentation contracts', () => {
  it('normalizes whitespace and promotes assistant markdown section headings', () => {
    expect(normalizeWorkProcessText('  line one  \n\n\n\nline two  ')).toBe('line one\n\nline two');
    expect(normalizeWorkProcessText('item\n  nested\n\tindented')).toBe('item\n  nested\n\tindented');

    const normalizedMarkdown = normalizeAssistantMarkdown('Summary:\n\n- **Who:** Edit\n\n\n- **Use:** help');
    expect(normalizedMarkdown).toContain('### Summary');
    expect(normalizedMarkdown).not.toContain('\n\n\n');
  });

  it('presents tool-backed commentary and unwraps line-numbered file previews without noisy labels', () => {
    const trace: ConversationWorkTrace = {
      status: 'complete',
      summary: '回复已完成',
      updatedAt: now + 4000,
      blocks: [
        {
          id: 'runtime-run',
          kind: 'reasoning',
          title: 'Agent Loop complete',
          status: 'complete',
          summary: 'Model and tool loop completed.',
          toolCalls: [],
          startedAt: now,
          completedAt: now + 3000,
        },
        {
          id: 'runtime-loop-1',
          kind: 'llm_turn',
          title: 'LLM turn',
          status: 'complete',
          result: { status: 'complete', toolCallIds: ['tool-read', 'tool-glob'] },
          items: [textItem('Read files before answering.', 0)],
          toolCalls: [
            {
              id: 'tool-read',
              toolName: 'read_file',
              status: 'complete',
              argsPreview: JSON.stringify({ path: 'package.json' }),
              resultPreview: String.raw`{"ok":true,"data":{"content":[{"type":"text","text":"     1->{\n     2->  \"name\": \"rdc-agent\",\n     3->  \"version\": \"1.0.0\",\n     4->  \"description\": \"RenderDoc Debug Agent - Vertical Framework\"`,
              displayOrder: 1,
              startedAt: now + 400,
              completedAt: now + 500,
            },
            {
              id: 'tool-glob',
              toolName: 'glob',
              status: 'complete',
              argsPreview: JSON.stringify({ pattern: 'src/main/*' }),
              resultPreview: JSON.stringify({
                ok: true,
                data: {
                  content: [{ type: 'text', text: 'src/main/index.ts\nsrc/main/conversation\nsrc/main/workflow' }],
                },
              }),
              displayOrder: 2,
              startedAt: now + 600,
              completedAt: now + 700,
            },
          ],
          startedAt: now + 400,
          completedAt: now + 700,
        },
        {
          id: 'assistant-output',
          kind: 'output',
          title: 'Generate final answer',
          status: 'complete',
          summary: 'Final answer generated.',
          toolCalls: [],
          startedAt: now + 800,
          completedAt: now + 900,
        },
      ],
    };

    const presentation = buildWorkProcessPresentation(trace, t);
    const flatRows = flattenRows(presentation.rows);
    const visibleText = collectVisible(presentation.rows).join('\n');

    expect(presentation.summary).toBe('');
    for (const forbidden of [
      'Agent Loop complete',
      'Generate final answer',
      'Final answer generated.',
      '"path": "package.json"',
      'Called tool',
    ]) {
      expect(visibleText).not.toContain(forbidden);
    }

    const loopSection = presentation.rows.find(
      (row): row is Extract<WorkProcessRow, { type: 'section' }> => row.type === 'section',
    );
    expect(loopSection).toBeDefined();
    if (!loopSection) return;
    const loopOutputs = stepsOfType(loopSection, 'output');
    expect(loopOutputs).toHaveLength(1);
    expect(loopOutputs[0]?.text).toBe('Read files before answering.');
    expect(loopOutputs[0]?.phase).toBe('commentary');
    expect('proseText' in loopSection).toBe(false);
    expect(stepsOfType(loopSection, 'thinking')).toHaveLength(0);
    expect(loopSection.stepCount).toBe(2);
    expect(loopSection.steps.map((row) => row.type).join(',')).toBe('output,tool,tool');

    const globRow = flatRows.find(
      (row): row is Extract<WorkProcessRow, { type: 'tool' }> => row.type === 'tool' && row.toolName === 'glob',
    );
    const readRow = flatRows.find(
      (row): row is Extract<WorkProcessRow, { type: 'tool' }> => row.type === 'tool' && row.toolName === 'read_file',
    );
    expect(readRow?.verb).toBe('已读取');
    expect(globRow?.verb).toBe('已列出');
    expect(readRow?.previewLines.some((line) => line.includes('"name": "rdc-agent"'))).toBe(true);
    expect(readRow?.previewLines.join('\n')).not.toContain('->');
    expect(presentation.actionCount).toBe(2);
  });

  it('tracks raw, summary, active, untimed, and deduplicated thinking rows accurately', () => {
    const rawThinkingPresentation = buildWorkProcessPresentation(
      {
        status: 'complete',
        updatedAt: now + 9800,
        blocks: [
          {
            id: 'runtime-loop-raw',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: { status: 'complete', toolCallIds: ['think-glob'] },
            items: [
              {
                ...thinkingItem(rawThinking('provider-visible raw thinking'), 0),
                startedAt: now + 200,
                completedAt: now + 1700,
              },
              textItem('Tool result reviewed.', 1),
            ],
            toolCalls: [
              {
                id: 'think-glob',
                toolName: 'glob',
                status: 'complete',
                argsPreview: JSON.stringify({ pattern: 'src/**/*.ts' }),
                displayOrder: 2,
                startedAt: now + 200,
                completedAt: now + 220,
              },
            ],
            startedAt: now + 200,
            completedAt: now + 220,
          },
        ],
      },
      t,
    );
    const rawThinkingSection = rawThinkingPresentation.rows.find(
      (row): row is Extract<WorkProcessRow, { type: 'section' }> => row.type === 'section',
    );
    const rawThinkingRow = sectionThinking(rawThinkingSection);
    expect(rawThinkingRow?.label).toBe(t('chat.workProcessThoughtFor', { duration: formatDuration('zh-CN', 1500) }));
    expect(rawThinkingRow?.preview).toBe('provider-visible raw thinking');
    expect(rawThinkingRow?.openByDefault).toBe(false);

    const untimedThinking = buildWorkProcessPresentation(
      {
        status: 'complete',
        updatedAt: now,
        blocks: [
          {
            id: 'runtime-loop-untimed',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: { status: 'complete', toolCallIds: ['untimed-glob'] },
            items: [thinkingItem(rawThinking('arrived complete'), 0)],
            toolCalls: [
              {
                id: 'untimed-glob',
                toolName: 'glob',
                status: 'complete',
                argsPreview: '{}',
                displayOrder: 1,
                startedAt: now,
                completedAt: now + 5,
              },
            ],
            startedAt: now,
            completedAt: now + 5,
          },
        ],
      },
      t,
    );
    expect(
      sectionThinking(
        untimedThinking.rows.find((row): row is Extract<WorkProcessRow, { type: 'section' }> => row.type === 'section'),
      )?.label,
    ).toBe('已思考');

    const activeRaw = buildWorkProcessPresentation(
      {
        status: 'running',
        updatedAt: now + 9810,
        blocks: [
          {
            id: 'runtime-loop-raw-active',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'running',
            result: { status: 'streaming', toolCallIds: ['think-glob-active'] },
            items: [
              thinkingItem(rawThinking('provider-visible raw thinking while live'), 0, 'streaming'),
              textItem('Working…', 1),
            ],
            toolCalls: [
              {
                id: 'think-glob-active',
                toolName: 'glob',
                status: 'running',
                argsPreview: JSON.stringify({ pattern: 'src/**/*.ts' }),
                displayOrder: 2,
                startedAt: now + 200,
              },
            ],
            startedAt: now + 200,
          },
        ],
      },
      t,
    );
    const activeRawRow = sectionThinking(
      activeRaw.rows.find((row): row is Extract<WorkProcessRow, { type: 'section' }> => row.type === 'section'),
    );
    expect(activeRawRow?.label).toBe('正在思考…');
    expect(activeRawRow?.openByDefault).toBe(true);

    const activeSummary = buildWorkProcessPresentation(
      {
        status: 'running',
        updatedAt: now + 9820,
        blocks: [
          {
            id: 'runtime-loop-summary-active',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'running',
            result: { status: 'streaming', toolCallIds: ['think-read-active'] },
            items: [
              thinkingItem(summaryThinking('planning the next tool call'), 0, 'streaming'),
              textItem('Working…', 1),
            ],
            toolCalls: [
              {
                id: 'think-read-active',
                toolName: 'read_file',
                status: 'running',
                argsPreview: JSON.stringify({ path: 'README.md' }),
                displayOrder: 2,
                startedAt: now + 210,
              },
            ],
            startedAt: now + 210,
          },
        ],
      },
      t,
    );
    expect(
      sectionThinking(
        activeSummary.rows.find((row): row is Extract<WorkProcessRow, { type: 'section' }> => row.type === 'section'),
      )?.openByDefault,
    ).toBe(true);

    const summaryPresentation = buildWorkProcessPresentation(
      {
        status: 'complete',
        updatedAt: now + 9900,
        blocks: [
          {
            id: 'runtime-loop-summary',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: { status: 'complete', toolCallIds: [], stopReason: 'end_turn', outputPhase: 'final_answer' },
            items: [
              {
                ...thinkingItem(summaryThinking('The user asks in Chinese. Now answer in Chinese.'), 0),
                startedAt: now + 225,
                completedAt: now + 230,
              },
              textItem('Turn result.', 1, { phase: 'final_answer' }),
            ],
            toolCalls: [],
            startedAt: now + 225,
            completedAt: now + 230,
          },
        ],
      },
      t,
    );
    const summarySection = summaryPresentation.rows.find(
      (row): row is Extract<WorkProcessRow, { type: 'section' }> => row.type === 'section',
    );
    expect(summarySection).toBeDefined();
    if (!summarySection) return;
    expect(occurrences(summaryPresentation.rows, 'Turn result.')).toBe(1);
    expect(stepsOfType(summarySection, 'output').every((row) => row.phase === 'final_answer')).toBe(true);
    const summaryRow = sectionThinking(summarySection);
    expect(summaryRow?.label).toBe('已思考 · 5ms');
    expect(summaryRow && 'kindLabel' in summaryRow).toBe(false);
    expect(summaryRow?.openByDefault).toBe(false);

    const duplicateSummary = 'I have all the answers from memory. Let me respond concisely in Chinese.';
    const duplicatePresentation = buildWorkProcessPresentation(
      {
        status: 'complete',
        updatedAt: now + 9965,
        blocks: [
          {
            id: 'runtime-loop-duplicate-before-tools',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: { status: 'complete', toolCallIds: ['duplicate-tool-read'] },
            items: [thinkingItem(summaryThinking(duplicateSummary), 0)],
            toolCalls: [
              {
                id: 'duplicate-tool-read',
                toolName: 'read_file',
                status: 'complete',
                argsPreview: JSON.stringify({ path: 'project-identity' }),
                displayOrder: 1,
                startedAt: now + 352,
                completedAt: now + 356,
              },
            ],
            startedAt: now + 352,
            completedAt: now + 356,
          },
          {
            id: 'runtime-loop-duplicate-after-tools',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: { status: 'complete', toolCallIds: [], stopReason: 'end_turn', outputPhase: 'final_answer' },
            items: [
              thinkingItem(summaryThinking(duplicateSummary), 2),
              textItem('Final answer body only.', 3, { phase: 'final_answer' }),
            ],
            toolCalls: [],
            startedAt: now + 360,
            completedAt: now + 365,
          },
        ],
      },
      t,
    );
    const duplicateThinking = flattenRows(duplicatePresentation.rows).filter(
      (row): row is Extract<WorkProcessRow, { type: 'thinking' }> => row.type === 'thinking',
    );
    expect(duplicateThinking).toHaveLength(1);
    expect(duplicateThinking[0]?.preview).toBe(duplicateSummary);
    const duplicateSections = duplicatePresentation.rows.filter(
      (row): row is Extract<WorkProcessRow, { type: 'section' }> => row.type === 'section',
    );
    expect(duplicateSections).toHaveLength(2);
    expect(duplicateSections[1]?.steps.map((row) => row.type).join(',')).toBe('output');
    expect(occurrences(duplicatePresentation.rows, 'Final answer body only.')).toBe(1);
  });

  it('isolates streaming closing thinking, opaque thinking, and toolless commentary', () => {
    const streamingPresentation = buildWorkProcessPresentation(
      {
        status: 'running',
        updatedAt: now + 9967,
        blocks: [
          {
            id: 'runtime-loop-response-before-tools',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: { status: 'complete', toolCallIds: ['response-tool-memory'] },
            items: [
              thinkingItem(summaryThinking('Read project memory before answering.'), 0),
              textItem('Read memory before answer.', 1),
            ],
            toolCalls: [
              {
                id: 'response-tool-memory',
                toolName: 'memory_read',
                status: 'complete',
                argsPreview: JSON.stringify({ key: 'project-identity' }),
                displayOrder: 2,
                startedAt: now + 370,
                completedAt: now + 375,
              },
            ],
            startedAt: now + 370,
            completedAt: now + 375,
          },
          {
            id: 'assistant-output',
            kind: 'output',
            title: 'Assistant output ready',
            status: 'complete',
            summary: 'Final answer generated.',
            toolCalls: [],
            startedAt: now + 376,
            completedAt: now + 379,
          },
          {
            id: 'runtime-loop-response-final',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'running',
            result: { status: 'streaming', toolCallIds: [] },
            items: [
              thinkingItem(summaryThinking('Now produce the final answer.'), 3, 'streaming'),
              textItem('Streaming final answer tokens.', 4, { phase: 'final_answer', status: 'streaming' }),
            ],
            toolCalls: [],
            startedAt: now + 380,
          },
        ],
      },
      t,
    );
    expect(streamingPresentation.rows.map((row) => row.type).join(',')).toBe('section,section');
    const closingSection = streamingPresentation.rows
      .filter((row): row is Extract<WorkProcessRow, { type: 'section' }> => row.type === 'section')
      .at(-1);
    const closingThinking = sectionThinking(closingSection);
    expect(closingThinking?.openByDefault).toBe(true);
    expect(closingThinking?.preview).toBe('Now produce the final answer.');
    expect(JSON.stringify(closingThinking)).not.toContain('Streaming final answer tokens.');
    expect(
      stepsOfType(closingSection!, 'output')
        .map((row) => `${row.phase}:${row.status}:${row.text}`)
        .join('|'),
    ).toBe('final_answer:running:Streaming final answer tokens.');

    const settledClosing = buildWorkProcessPresentation(
      {
        status: 'complete',
        updatedAt: now + 9968,
        blocks: [
          {
            id: 'runtime-loop-response-before-tools-settled',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: { status: 'complete', toolCallIds: ['response-tool-memory-settled'] },
            items: [
              thinkingItem(summaryThinking('Read project memory before answering settled.'), 0),
              textItem('Read memory before answer.', 1),
            ],
            toolCalls: [
              {
                id: 'response-tool-memory-settled',
                toolName: 'memory_read',
                status: 'complete',
                argsPreview: JSON.stringify({ key: 'project-identity' }),
                displayOrder: 2,
                startedAt: now + 370,
                completedAt: now + 375,
              },
            ],
            startedAt: now + 370,
            completedAt: now + 375,
          },
          {
            id: 'runtime-loop-response-final-settled',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: { status: 'complete', toolCallIds: [], stopReason: 'end_turn', outputPhase: 'final_answer' },
            items: [
              thinkingItem(summaryThinking('Now produce the final answer settled.'), 3),
              textItem('Final answer body.', 4, { phase: 'final_answer' }),
            ],
            toolCalls: [],
            startedAt: now + 380,
            completedAt: now + 390,
          },
        ],
      },
      t,
    );
    const settledClosingThinking = sectionThinking(
      settledClosing.rows
        .filter((row): row is Extract<WorkProcessRow, { type: 'section' }> => row.type === 'section')
        .at(-1),
    );
    expect(settledClosingThinking?.openByDefault).toBe(false);
    expect(settledClosingThinking?.preview).toBe('Now produce the final answer settled.');

    const activeFinalThinking = buildWorkProcessPresentation(
      {
        status: 'running',
        updatedAt: now + 9970,
        blocks: [
          {
            id: 'runtime-loop-final-active',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'running',
            result: { status: 'streaming', toolCallIds: [], stopReason: 'end_turn', outputPhase: 'final_answer' },
            items: [thinkingItem(rawThinking('compose the final answer while streaming'), 0, 'streaming')],
            toolCalls: [],
            startedAt: now + 400,
          },
        ],
      },
      t,
    );
    const activeFinalRow = sectionThinking(
      activeFinalThinking.rows.find(
        (row): row is Extract<WorkProcessRow, { type: 'section' }> => row.type === 'section',
      ),
    );
    expect(activeFinalRow?.openByDefault).toBe(true);
    expect(activeFinalRow?.label).toBe('正在思考…');

    const opaquePresentation = buildWorkProcessPresentation(
      {
        status: 'complete',
        updatedAt: now + 9970,
        blocks: [
          {
            id: 'runtime-loop-opaque',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: { status: 'complete', toolCallIds: [], stopReason: 'end_turn', outputPhase: 'final_answer' },
            items: [thinkingItem(opaqueThinking, 0)],
            toolCalls: [],
            startedAt: now + 350,
            completedAt: now + 360,
          },
        ],
      },
      t,
    );
    expect(opaquePresentation.rows).toHaveLength(0);

    const opaqueToolPresentation = buildWorkProcessPresentation(
      {
        status: 'complete',
        updatedAt: now + 9980,
        blocks: [
          {
            id: 'runtime-loop-opaque-tool',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: {
              status: 'complete',
              toolCallIds: ['tool-opaque-search'],
              stopReason: 'tool_use',
              outputPhase: 'commentary',
            },
            items: [thinkingItem(opaqueThinking, 0)],
            toolCalls: [
              {
                id: 'tool-opaque-search',
                toolName: 'web_search',
                status: 'complete',
                argsPreview: JSON.stringify({ query: 'GPU news' }),
                resultPreview: JSON.stringify({ ok: true, data: { results: [{ url: 'https://example.com' }] } }),
                displayOrder: 1,
                startedAt: now + 370,
                completedAt: now + 390,
              },
            ],
            startedAt: now + 360,
            completedAt: now + 390,
          },
        ],
      },
      t,
    );
    const opaqueToolRows = flattenRows(opaqueToolPresentation.rows);
    expect(opaqueToolRows.some((row) => row.type === 'tool' && row.toolName === 'web_search')).toBe(true);
    expect(opaqueToolRows.some((row) => row.type === 'thinking')).toBe(false);

    const toollessCommentary = buildWorkProcessPresentation(
      {
        status: 'running',
        updatedAt: now + 9990,
        blocks: [
          {
            id: 'runtime-loop-toolless-commentary',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: { status: 'complete', toolCallIds: [], stopReason: 'end_turn', outputPhase: 'commentary' },
            items: [textItem('Need one answer before continuing.', 0)],
            toolCalls: [],
            startedAt: now + 400,
            completedAt: now + 410,
          },
        ],
      },
      t,
    );
    expect(
      flattenRows(toollessCommentary.rows).some(
        (row) =>
          row.type === 'output' && row.text === 'Need one answer before continuing.' && row.phase === 'commentary',
      ),
    ).toBe(true);
  });

  it('presents pending auto-review approvals, ask_user batches, web, shell, skill, file, and MCP tool rows cleanly', () => {
    const approvalPresentation = buildWorkProcessPresentation(
      {
        status: 'running',
        updatedAt: now + 7500,
        blocks: [
          {
            id: 'runtime-loop-tool-approval',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'running',
            result: { status: 'complete', toolCallIds: ['tool-1'] },
            toolCalls: [
              {
                id: 'tool-1',
                toolName: 'web_search',
                status: 'running',
                argsPreview: JSON.stringify({ query: 'latest Claude news' }),
                resultPreview: JSON.stringify({
                  ok: false,
                  error: { message: 'approval required', details: { code: 'APPROVAL_REQUIRED' } },
                }),
                approval: {
                  approvalId: 'tool-approval-tool-1',
                  status: 'pending',
                  reason: 'Network tool "web_search" requires approval in the current permission mode.',
                  risk: 'medium',
                  reviewer: 'auto_review',
                },
                startedAt: now + 4300,
              },
            ],
            startedAt: now + 4300,
          },
        ],
      },
      t,
    );
    const approvalRow = flattenRows(approvalPresentation.rows).find(
      (row): row is Extract<WorkProcessRow, { type: 'tool' }> => row.type === 'tool' && row.toolName === 'web_search',
    );
    expect(approvalRow?.approval?.verb).toBe('自动审查中');
    expect(approvalRow?.approval?.message).toContain('web_search');
    expect(approvalRow?.previewLines).toHaveLength(0);

    const askUserPresentation = buildWorkProcessPresentation(
      {
        status: 'running',
        updatedAt: now + 6000,
        blocks: [
          {
            id: 'tool-ask-user',
            kind: 'user_input',
            title: 'Called ask_user',
            status: 'running',
            toolCalls: [
              {
                id: 'tool-ask',
                toolName: 'ask_user',
                status: 'running',
                argsPreview: '2 questions',
                userInputQuestions: [
                  {
                    questionId: 'smoke-path',
                    prompt: 'Which smoke path should I use?',
                    allowFreeform: true,
                    options: [
                      { optionId: 'read-only', label: 'Read-only smoke' },
                      { optionId: 'edit', label: 'Edit smoke' },
                    ],
                  },
                  {
                    questionId: 'smoke-name',
                    prompt: 'What should I call this smoke run?',
                    allowFreeform: true,
                    options: [],
                  },
                ],
                startedAt: now + 3000,
              },
            ],
            startedAt: now + 3000,
          },
        ],
      },
      t,
    );
    const askUserRow = flattenRows(askUserPresentation.rows).find(
      (row): row is Extract<WorkProcessRow, { type: 'userInput' }> => row.type === 'userInput',
    );
    expect(askUserRow?.verb).toBe('正在询问');
    expect(askUserRow?.questionCount).toBe(2);
    expect(askUserRow?.items).toHaveLength(2);
    expect(askUserRow?.items[0]?.prompt).toContain('Which smoke path');

    const webSearchPresentation = buildWorkProcessPresentation(
      {
        status: 'complete',
        updatedAt: now + 9100,
        blocks: [
          {
            id: 'runtime-loop-web',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: { status: 'complete', toolCallIds: ['tool-web-search'] },
            items: [textItem('Search the web.', 0)],
            toolCalls: [
              {
                id: 'tool-web-search',
                toolName: 'web_search',
                status: 'complete',
                argsPreview: JSON.stringify({ query: 'RenderDoc' }),
                resultPreview: JSON.stringify({
                  ok: true,
                  data: {
                    content: [{ type: 'text', text: 'Search query: RenderDoc' }],
                    details: {
                      kind: 'search',
                      provider: 'DuckDuckGo HTML',
                      resultCount: 1,
                      results: [{ title: 'RenderDoc', url: 'https://renderdoc.org/', snippet: 'Graphics debugger.' }],
                    },
                  },
                }),
                startedAt: now + 7000,
                completedAt: now + 7020,
              },
            ],
            startedAt: now + 7000,
            completedAt: now + 7020,
          },
        ],
      },
      t,
    );
    const webSearchRow = flattenRows(webSearchPresentation.rows).find(
      (row): row is Extract<WorkProcessRow, { type: 'tool' }> => row.type === 'tool' && row.toolName === 'web_search',
    );
    expect(webSearchRow?.verb).toBe('已联网搜索');
    expect(webSearchRow?.webQuery).toBe('RenderDoc');
    expect(webSearchRow?.webPages?.[0]).toMatchObject({
      domain: 'renderdoc.org',
      title: 'RenderDoc',
      snippet: 'Graphics debugger.',
    });
    expect(webSearchRow?.webPages?.[0]?.read).not.toBe(true);
    expect(webSearchRow?.previewLines.some((line) => /Provider:|Results:/.test(line))).toBe(false);

    const webFetchPresentation = buildWorkProcessPresentation(
      {
        status: 'complete',
        updatedAt: now + 9200,
        blocks: [
          {
            id: 'runtime-loop-web-fetch',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: { status: 'complete', toolCallIds: ['tool-web-fetch'] },
            items: [textItem('Fetch the page.', 0)],
            toolCalls: [
              {
                id: 'tool-web-fetch',
                toolName: 'web_fetch',
                status: 'complete',
                argsPreview: JSON.stringify({ url: 'https://www.example.com/docs/guide' }),
                resultPreview: JSON.stringify({
                  ok: true,
                  data: {
                    content: [
                      {
                        type: 'text',
                        text: 'URL: https://www.example.com/docs/guide\nTitle: Example Guide\nStatus: 200 OK',
                      },
                    ],
                    details: {
                      kind: 'fetch',
                      url: 'https://www.example.com/docs/guide',
                      status: 200,
                      statusText: 'OK',
                      bytes: 2048,
                      truncated: false,
                      title: 'Example Guide',
                    },
                  },
                }),
                startedAt: now + 8000,
                completedAt: now + 8050,
              },
            ],
            startedAt: now + 8000,
            completedAt: now + 8050,
          },
        ],
      },
      t,
    );
    const webFetchRow = flattenRows(webFetchPresentation.rows).find(
      (row): row is Extract<WorkProcessRow, { type: 'tool' }> => row.type === 'tool' && row.toolName === 'web_fetch',
    );
    expect(webFetchRow?.verb).toBe('已抓取');
    expect(webFetchRow?.icon).toBe('web-fetch');
    expect(webFetchRow?.icon).not.toBe(webSearchRow?.icon);
    expect(webFetchRow?.webPages?.[0]).toMatchObject({
      domain: 'example.com',
      url: 'https://www.example.com/docs/guide',
      title: 'Example Guide',
      state: 'done',
    });
    expect(webFetchRow?.diagnostics).toContainEqual(
      expect.objectContaining({ value: expect.stringContaining('"bytes":2048') }),
    );
    expect(webFetchRow?.bodyText).toBeUndefined();
    expect(webFetchRow?.previewLines).toHaveLength(0);

    const shellPresentation = buildWorkProcessPresentation(
      {
        status: 'complete',
        updatedAt: now + 9300,
        blocks: [
          {
            id: 'runtime-loop-shell-envelope',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: { status: 'complete', toolCallIds: ['tool-shell-envelope'] },
            items: [textItem('Ran typecheck.', 0)],
            toolCalls: [
              {
                id: 'tool-shell-envelope',
                toolName: 'shell',
                status: 'complete',
                argsPreview: JSON.stringify({ command: 'pnpm run typecheck' }),
                resultPreview: JSON.stringify({
                  ok: true,
                  data: {
                    content: [{ type: 'text', text: 'Found 0 errors.' }],
                    details: { command: 'pnpm run typecheck', exitCode: 0 },
                  },
                  duration_ms: 90,
                  trace_id: 'tool-shell-envelope',
                }),
                startedAt: now + 8000,
                completedAt: now + 8090,
              },
            ],
            startedAt: now + 8000,
            completedAt: now + 8090,
          },
        ],
      },
      t,
    );
    const shellRow = flattenRows(shellPresentation.rows).find(
      (row): row is Extract<WorkProcessRow, { type: 'tool' }> => row.type === 'tool' && row.toolName === 'shell',
    );
    expect(shellRow?.previewKind).toBe('shell');
    expect(shellRow?.commandText).toBe('pnpm run typecheck');
    expect(shellRow?.previewLines.some((line) => line.includes('Found 0 errors.'))).toBe(true);
    expect(shellRow?.previewLines.join('\n')).not.toContain('trace_id');
    expect(shellRow?.previewLines.join('\n')).not.toContain('duration_ms');
    expect(shellRow?.diagnostics).toContainEqual(
      expect.objectContaining({ value: expect.stringContaining('trace_id') }),
    );

    const skillPresentation = buildWorkProcessPresentation(
      {
        status: 'complete',
        updatedAt: now + 9400,
        blocks: [
          {
            id: 'runtime-loop-skill-envelope',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: { status: 'complete', toolCallIds: ['tool-skill-envelope'] },
            items: [textItem('Loaded skill.', 0)],
            toolCalls: [
              {
                id: 'tool-skill-envelope',
                toolName: 'skill_read',
                status: 'complete',
                argsPreview: JSON.stringify({ skill_id: 'arming-thought' }),
                resultPreview: JSON.stringify({
                  ok: true,
                  data: {
                    content: [
                      {
                        type: 'text',
                        text: '# Title\n\nFull skill markdown body that must stay in raw only.\n\n## Extra\n\nmore',
                      },
                    ],
                    details: {
                      skillId: 'arming-thought',
                      description: 'Establish qiushi principles at conversation start.',
                      sourcePath: '/skills/arming-thought/SKILL.md',
                    },
                  },
                  duration_ms: 12,
                  trace_id: 'tool-skill-envelope',
                }),
                startedAt: now + 8100,
                completedAt: now + 8112,
              },
            ],
            startedAt: now + 8100,
            completedAt: now + 8112,
          },
        ],
      },
      t,
    );
    const skillRow = flattenRows(skillPresentation.rows).find(
      (row): row is Extract<WorkProcessRow, { type: 'tool' }> => row.type === 'tool' && row.toolName === 'skill_read',
    );
    expect(skillRow?.previewKind).toBe('skill');
    expect(skillRow?.pathChip).toBe('/skills/arming-thought/SKILL.md');
    expect(skillRow?.previewLines).toHaveLength(1);
    expect(skillRow?.previewLines[0]).toContain('Establish qiushi');
    expect(skillRow?.previewLines.join('\n')).not.toContain('Full skill markdown');
    expect(skillRow?.diagnostics).toContainEqual(
      expect.objectContaining({ value: expect.stringContaining('Full skill markdown') }),
    );

    const fileGutterPresentation = buildWorkProcessPresentation(
      {
        status: 'complete',
        updatedAt: now + 9500,
        blocks: [
          {
            id: 'runtime-loop-file-gutter',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: { status: 'complete', toolCallIds: ['tool-read-gutter'] },
            items: [textItem('Read project yaml.', 0)],
            toolCalls: [
              {
                id: 'tool-read-gutter',
                toolName: 'read_file',
                status: 'complete',
                argsPreview: JSON.stringify({ path: '.rdc-agent/project.yaml' }),
                resultPreview: JSON.stringify({
                  ok: true,
                  data: {
                    content: [{ type: 'text', text: '1→schema_version: "1"\n2→name: "rdc"\n3→' }],
                  },
                }),
                startedAt: now + 8200,
                completedAt: now + 8210,
              },
            ],
            startedAt: now + 8200,
            completedAt: now + 8210,
          },
        ],
      },
      t,
    );
    const fileGutterRow = flattenRows(fileGutterPresentation.rows).find(
      (row): row is Extract<WorkProcessRow, { type: 'tool' }> => row.type === 'tool' && row.toolName === 'read_file',
    );
    expect(fileGutterRow?.previewKind).toBe('file');
    expect(fileGutterRow?.pathChip).toBe('.rdc-agent/project.yaml');
    expect(fileGutterRow?.previewLines.join('\n')).not.toContain('→');
    expect(fileGutterRow?.previewLines.some((line) => line.includes('schema_version'))).toBe(true);

    const mcpPresentation = buildWorkProcessPresentation(
      {
        status: 'complete',
        updatedAt: now + 9200,
        blocks: [
          {
            id: 'runtime-loop-mcp',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'complete',
            result: { status: 'complete', toolCallIds: ['tool-mcp'] },
            toolCalls: [
              {
                id: 'tool-mcp',
                toolName: 'mcp__filesystem__read_file',
                status: 'complete',
                argsPreview: JSON.stringify({ path: 'README.md' }),
                resultPreview: JSON.stringify({ ok: true }),
                startedAt: now + 7100,
                completedAt: now + 7110,
              },
            ],
            startedAt: now + 7100,
            completedAt: now + 7110,
          },
        ],
      },
      t,
    );
    const mcpRow = flattenRows(mcpPresentation.rows).find(
      (row): row is Extract<WorkProcessRow, { type: 'tool' }> => row.type === 'tool',
    );
    expect(mcpRow?.target).toBe('filesystem/read_file');
    expect(mcpRow?.groupKind).toBe('mcp');
  });
});
