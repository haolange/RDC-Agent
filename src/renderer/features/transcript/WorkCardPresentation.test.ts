// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { localizedTranslator } from '../../i18n/messages';
import { ClipboardContext } from '../../lib/clipboard';
import { WorkCardHeader } from './WorkCardHeader';
import { WorkDisclosure } from './WorkDisclosure';
import { DelegationTaskDocument } from './DelegationTaskDocument';
import { CardBody, FamilyDetail, inlineSummaryOf, type ToolRowModel } from './WorkProcessToolCardParts';
import { ToolRow } from './WorkProcessRowParts';
import { DiagnosticRow } from './WorkProcessRows';
import { ScopedWorkDisclosure } from './ScopedWorkDisclosure';
import { WorkProcessContent } from './WorkProcessContent';
import { buildWorkProcessPresentation } from './workProcessTracePresentation';
import { createToolRowForPresentation } from './workProcessToolRows';

const t = localizedTranslator('zh-CN');

vi.mock('../../i18n', () => ({
  useI18n: () => ({ t: (key: string, values?: { count: number }) => `${key}${values ? `:${values.count}` : ''}` }),
}));
vi.mock('../../patterns/Markdown/MessageMarkdown', () => ({
  MessageMarkdown: ({ content }: { content: string }) => createElement('p', null, content),
}));

it.each([
  ['zh-CN', 'running', '像素历史查询'],
  ['en', 'complete', 'Pixel history'],
] as const)('shows the localized RenderDoc target on the collapsed %s step', (locale, status, text) => {
  const argsPreview = JSON.stringify({ operation: 'rd.texture.get_pixel_history', args: { event_id: 412 } });
  const row = createToolRowForPresentation(
    { id: 'history', toolName: 'rdc', status, startedAt: 1, argsPreview },
    localizedTranslator(locale),
  );
  if (row.type !== 'tool') throw new Error('Expected a tool row');
  expect(inlineSummaryOf(row)).toEqual({ text, code: false });
  const markup = renderToStaticMarkup(createElement(ToolRow, { row }));
  const card = new DOMParser().parseFromString(markup, 'text/html');
  expect(card.querySelector('.work-card-trigger')?.textContent).toContain(text);
  expect(card.body.textContent).not.toContain('rd.texture.get_pixel_history');
  expect(row.diagnostics).toContainEqual(expect.objectContaining({ value: argsPreview }));
});

it('keeps skill identity on the step line and exposes its copyable path only in details', () => {
  const row: ToolRowModel = {
    type: 'tool',
    id: 'skill',
    status: 'complete',
    verb: 'Loaded skill',
    category: 'runtime',
    icon: 'spark',
    groupKind: 'runtime',
    family: 'skill',
    toolName: 'skill_read',
    target: 'rdc-operations',
    duration: '',
    chips: ['rdc-operations'],
    pathChip: '/skills/rdc-operations/SKILL.md',
    previewLines: ['Read the tool manual.'],
  };
  const body = renderToStaticMarkup(createElement(CardBody, { row }));
  const detail = renderToStaticMarkup(createElement(FamilyDetail, { row }));
  expect(inlineSummaryOf(row)).toEqual({ text: 'rdc-operations', code: false });
  expect(body).not.toContain('work-process-path-chip');
  expect(body).not.toContain('SKILL.md');
  expect(detail).toContain('/skills/rdc-operations/SKILL.md');
  expect(detail).toContain('Read the tool manual.');
  expect(detail).toContain('work-process-tool-card-copy');
});

it.each(['approved', 'pending', 'rejected', 'cancelled'] as const)(
  'discloses %s approval without requiring output and retains it after updates',
  async (status) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const row: ToolRowModel = {
      type: 'tool',
      id: `approval-${status}`,
      status: 'complete',
      verb: 'Ran command',
      category: 'task',
      icon: 'terminal',
      groupKind: 'task',
      family: 'shell',
      toolName: 'shell.command',
      target: '',
      duration: '',
      previewLines: [],
      approval: { status, verb: `Decision ${status}`, message: 'Original decision reason', metaLines: ['Risk low'] },
    };
    try {
      const render = (value: ToolRowModel) =>
        act(async () =>
          root.render(
            createElement(ScopedWorkDisclosure, {
              scope: `approval-${status}`,
              children: createElement(ToolRow, { row: value }),
            }),
          ),
        );
      await render(row);
      const trigger = host.querySelector<HTMLButtonElement>('.work-card-trigger')!;
      expect(trigger.disabled).toBe(false);
      expect(host.querySelector('[data-testid="work-process-tool-approval"]')).toBeNull();
      expect(host.textContent?.includes('Original decision reason')).toBe(status !== 'approved');
      if (status !== 'approved') {
        await render({ ...row, approval: { ...row.approval!, verb: row.verb } });
        expect(host.querySelector('.work-process-tool-approval-attention')?.textContent).toBe(
          'Original decision reason',
        );
      }
      await act(async () => trigger.click());
      expect(
        host.querySelector('.work-process-tool-card-expand [data-testid="work-process-tool-approval"]')?.textContent,
      ).toContain('Original decision reason');
      await render({ ...row, duration: '100ms' });
      expect(host.querySelector('.work-card-trigger')?.getAttribute('aria-expanded')).toBe('true');
      await act(async () => trigger.click());
      expect(host.querySelector('[data-testid="work-process-tool-approval"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  },
);

const documentText = JSON.stringify({
  capsule: {
    task: 'Original task',
    goal: 'Original task',
    scope: 'Read only',
    outputRequirements: 'Original output',
    stopConditions: ['Original stop'],
    acceptedFacts: [{ statement: 'Original fact', qualification: 'Qualified', sourceRefs: ['source'] }],
    hypotheses: ['Hypothesis'],
    challengeRefs: ['challenge'],
    inputArtifactRefs: ['input'],
    negativePaths: [{ path: 'Exclude write', reason: 'Immutable', applicableWhen: 'Always', recheckWhen: 'Never' }],
    requiredSkillIds: ['skill'],
    profile: 'general',
    domainExtensions: {},
    budget: { maxToolCalls: 0, maxWallTimeMs: 0, maxSubagents: 0 },
  },
  completionRequirements: ['deliverable'],
});

it('uses one button for identity and preview with metadata before the preview', () => {
  const html = renderToStaticMarkup(
    createElement(WorkCardHeader, {
      icon: createElement('span', null, 'icon'),
      title: 'General',
      status: 'complete',
      duration: '14s',
      expanded: false,
      onClick: () => {},
      preview: 'original task',
    }),
  );
  expect(html.match(/<button/g)).toHaveLength(1);
  expect(html).toContain('aria-expanded="false"');
  expect(html.indexOf('14s')).toBeLessThan(html.indexOf('original task'));
});

it('places progress after the faded task preview below the header divider', () => {
  const render = (expanded: boolean) =>
    new DOMParser().parseFromString(
      renderToStaticMarkup(
        createElement(WorkCardHeader, {
          icon: createElement('span', null, 'icon'),
          title: 'General',
          status: 'complete',
          duration: '14s',
          expanded,
          onClick: () => {},
          preview: expanded ? undefined : 'Original task',
          trailingPreview: createElement('span', { className: 'work-process-subagent-dots' }, 'dots'),
        }),
      ),
      'text/html',
    );
  const collapsed = render(false);
  const opened = render(true);
  expect(collapsed.querySelector('.work-card-preview')?.textContent).toBe('Original taskdots');
  expect(collapsed.querySelector('.work-process-tool-card-header .work-process-subagent-dots')).toBeNull();
  expect(
    collapsed.querySelector('.work-card-preview > .work-card-preview-trailing .work-process-subagent-dots'),
  ).not.toBeNull();
  expect(collapsed.querySelector('.work-card-trigger')?.classList.contains('has-preview')).toBe(true);
  expect(opened.querySelector('.work-card-preview')).toBeNull();
  expect(opened.querySelector('.work-process-subagent-dots')).toBeNull();
  expect(opened.querySelectorAll('.work-card-trigger')).toHaveLength(1);
});

it('unmounts closed content, hides opened preview and removes unavailable actions', () => {
  const render = (open: boolean, disabled = false) =>
    renderToStaticMarkup(
      createElement(WorkDisclosure, {
        title: 'Final',
        preview: 'preview',
        open,
        disabled,
        onToggle: () => {},
        children: 'complete original reply',
      }),
    );
  expect(render(false)).not.toContain('complete original reply');
  expect(render(true)).not.toContain('>preview<');
  expect(render(true)).toContain('complete original reply');
  expect(render(false, true)).not.toContain('<button');
});

it('keeps original fields reachable while hiding secondary groups initially and preserving zero budgets', () => {
  const render = (open: boolean) =>
    renderToStaticMarkup(
      createElement(DelegationTaskDocument, {
        text: documentText,
        factsOpen: open,
        constraintsOpen: open,
        toggle: () => {},
      }),
    );
  const closed = render(false);
  expect(closed).toContain('Original output');
  expect(closed).not.toContain('Original fact');
  expect(closed).not.toContain('Exclude write');
  expect(closed.match(/Original task/g)).toHaveLength(1);
  expect(closed).toContain('chat.subagentBudgetChildren:0');
  const opened = render(true);
  for (const text of [
    'Original fact',
    'Qualified',
    'source',
    'Hypothesis',
    'challenge',
    'input',
    'Exclude write',
    'Immutable',
    'Always',
    'Never',
    'skill',
    'general',
    'deliverable',
  ]) {
    expect(opened).toContain(text);
  }
  expect(opened).not.toContain('chat.subagentFieldDomain');
  expect(opened).not.toContain('chat.subagentFieldModel');
  expect(opened).not.toContain('chat.subagentFieldReasoning');
  const document = new DOMParser().parseFromString(opened, 'text/html');
  expect(document.querySelectorAll('.work-document-surface')).toHaveLength(0);
  expect(document.querySelector('.work-process-subagent-task-document')?.textContent).toContain('Original output');
  expect(document.querySelector('.work-process-subagent-task-document')?.textContent).not.toContain('Original fact');
  expect(document.querySelectorAll('.work-delegation-document > .work-disclosure')).toHaveLength(2);
  expect(document.querySelectorAll('.work-delegation-document > .work-disclosure.variant-fold')).toHaveLength(2);
  expect(
    document.querySelectorAll('.work-delegation-document > .work-disclosure.variant-fold > .work-disclosure-header'),
  ).toHaveLength(2);
  expect(
    document.querySelectorAll('.work-delegation-document > .work-disclosure.variant-fold .work-disclosure-body'),
  ).toHaveLength(2);
});

it('shows exact duplicate summary/output only once and keeps distinct output', () => {
  const row: ToolRowModel = {
    type: 'tool',
    id: 'complete',
    status: 'complete',
    verb: 'Completed',
    category: 'task',
    icon: 'turn-complete',
    groupKind: 'task',
    family: 'generic',
    toolName: 'turn_complete',
    target: '',
    duration: '25ms',
    previewLines: ['Completion recorded.'],
    bodyText: 'Completion recorded.',
    bodyLines: ['Completion recorded.'],
  };
  const detail = (value: ToolRowModel) =>
    new DOMParser().parseFromString(renderToStaticMarkup(createElement(FamilyDetail, { row: value })), 'text/html').body
      .textContent ?? '';
  expect(inlineSummaryOf(row)?.text).toBe('Completion recorded.');
  expect(renderToStaticMarkup(createElement(CardBody, { row }))).toBe('');
  expect(detail(row)).not.toContain('Completion recorded.');
  expect(detail({ ...row, bodyLines: ['Completion recorded.', 'Warning retained.'] })).toContain('Warning retained.');
  expect(detail({ ...row, bodyLines: ['Completion recorded!'] })).toContain('Completion recorded!');
});

it('uses one semantic tool card for normal, compact and background wait densities', () => {
  const row: ToolRowModel = {
    type: 'tool',
    id: 'inline',
    status: 'complete',
    verb: 'Wait ended',
    category: 'task',
    icon: 'background-wait',
    groupKind: 'task',
    family: 'generic',
    toolName: 'background_wait',
    target: '',
    duration: '5s',
    previewLines: [],
    diagnostics: [{ label: 'Args', value: 'executionId: e1' }],
    bodyText: 'completed',
    bodyLines: [],
  };
  const normal = new DOMParser().parseFromString(
    renderToStaticMarkup(
      createElement(ToolRow, {
        row: { ...row, toolName: 'turn_complete' },
        density: 'normal',
      }),
    ),
    'text/html',
  );
  const compact = new DOMParser().parseFromString(
    renderToStaticMarkup(
      createElement(ToolRow, {
        row: { ...row, toolName: 'turn_complete' },
        density: 'compact',
      }),
    ),
    'text/html',
  );
  const wait = new DOMParser().parseFromString(renderToStaticMarkup(createElement(ToolRow, { row })), 'text/html');
  for (const document of [normal, compact, wait]) {
    expect(document.querySelectorAll('.work-process-tool-card')).toHaveLength(1);
    expect(document.querySelectorAll('.work-card-trigger')).toHaveLength(1);
    expect(document.querySelector('.work-card-trigger')?.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('.work-process-tool-inline')).toBeNull();
  }
  expect(normal.querySelector('.work-process-tool-card')?.classList.contains('is-compact')).toBe(false);
  expect(compact.querySelector('.work-process-tool-card')?.classList.contains('is-compact')).toBe(true);
  expect(normal.querySelector('.work-process-tool-card')?.textContent).toBe(
    compact.querySelector('.work-process-tool-card')?.textContent,
  );
  expect(wait.querySelector('.work-process-tool-card')?.classList.contains('is-compact')).toBe(true);
  expect(wait.querySelector('.work-process-tool-card')?.classList.contains('is-background-wait')).toBe(true);
  expect(wait.querySelector('.work-process-tool-card-body')).toBeNull();
});

it('keeps one event sequence and wording across process densities without inventing commentary', () => {
  const now = 1_700_000_000_000;
  const presentation = buildWorkProcessPresentation(
    {
      status: 'complete',
      updatedAt: now + 400,
      blocks: [
        {
          id: 'first-turn',
          kind: 'llm_turn',
          title: 'LLM turn',
          status: 'complete',
          result: { status: 'complete', toolCallIds: ['glob', 'shell'], outputPhase: 'commentary' },
          toolCalls: [
            {
              id: 'glob',
              toolName: 'glob',
              status: 'complete',
              argsPreview: '{"pattern":"*"}',
              resultPreview: '0 files',
              displayOrder: 1,
              startedAt: now + 10,
              completedAt: now + 20,
            },
            {
              id: 'shell',
              toolName: 'shell.command',
              status: 'complete',
              argsPreview: 'Get-ChildItem',
              resultPreview: 'completed',
              displayOrder: 2,
              startedAt: now + 30,
              completedAt: now + 40,
            },
          ],
          startedAt: now,
          completedAt: now + 40,
        },
        {
          id: 'diagnostic-hook.completed',
          kind: 'diagnostic',
          title: 'Runtime diagnostic',
          summary: 'Hook custom-audit: completed',
          diagnosticSeverity: 'info',
          status: 'complete',
          toolCalls: [],
          startedAt: now + 41,
          completedAt: now + 42,
        },
        {
          id: 'second-turn',
          kind: 'llm_turn',
          title: 'LLM turn',
          status: 'complete',
          result: { status: 'complete', toolCallIds: ['done'], outputPhase: 'commentary' },
          items: [
            {
              kind: 'thinking',
              status: 'complete',
              displayOrder: 3,
              startedAt: now + 200,
              completedAt: now + 220,
              providerOutputRef: { protocol: 'test', providerBlockKey: 'thinking', contentIndex: 0 },
              thinking: {
                kind: 'summary',
                source: 'anthropic-thinking',
                visibility: 'summary',
                text: 'Checked the result.',
              },
            },
          ],
          toolCalls: [
            {
              id: 'done',
              toolName: 'turn_complete',
              status: 'complete',
              argsPreview: '{}',
              resultPreview: JSON.stringify({ details: { disposition: 'completed', summary: 'The result is ready.' } }),
              displayOrder: 4,
              startedAt: now + 220,
              completedAt: now + 245,
            },
          ],
          startedAt: now + 200,
          completedAt: now + 245,
        },
      ],
    },
    t,
  );
  const render = (density: 'normal' | 'compact') =>
    new DOMParser().parseFromString(
      renderToStaticMarkup(
        createElement(WorkProcessContent, { presentation, density, embedded: density === 'compact', active: false }),
      ),
      'text/html',
    );
  const normal = render('normal');
  const compact = render('compact');
  for (const document of [normal, compact]) {
    expect(document.querySelectorAll('[data-testid="work-process-tool-card"]')).toHaveLength(3);
    expect(document.querySelectorAll('.work-process-tool-card-header')).toHaveLength(4);
    // The search and the command say what came back on their own line; only the outcome keeps a body.
    expect(document.querySelectorAll('.work-card-inline')).toHaveLength(2);
    expect(document.querySelectorAll('.work-process-tool-card-body')).toHaveLength(1);
    expect(document.querySelector('[data-testid="work-process-hook-diagnostic-card"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="work-process-hook-diagnostic-card"]')?.textContent).not.toContain(
      'Hook custom-audit: completed',
    );
    expect(document.querySelector('.work-process-thinking-summary')?.textContent).toContain('已思考 · 20ms');
    expect([...document.querySelectorAll('[data-testid="work-process-output"]')]).toHaveLength(0);
  }
  expect(normal.querySelector('.work-process-steps')?.textContent).toBe(
    compact.querySelector('.work-process-steps')?.textContent,
  );
  expect(
    [...compact.querySelectorAll('[data-testid="work-process-tool-card"]')].map((card) =>
      card.closest('li')?.getAttribute('data-testid'),
    ),
  ).toEqual(
    [...normal.querySelectorAll('[data-testid="work-process-tool-card"]')].map((card) =>
      card.closest('li')?.getAttribute('data-testid'),
    ),
  );
});

it('keeps an unlinked historical Hook in its event slot with its original message available on expansion', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const row = {
    type: 'diagnostic' as const,
    id: 'diagnostic-hook.completed',
    status: 'complete' as const,
    severity: 'info' as const,
    isHookDiagnostic: true,
    message: 'Hook custom-audit: completed',
    detailLines: [],
    duration: '',
  };
  try {
    await act(async () =>
      root.render(
        createElement(ScopedWorkDisclosure, {
          scope: 'historical-hook',
          children: createElement(DiagnosticRow, { row, density: 'compact' }),
        }),
      ),
    );
    expect(host.querySelector('.work-process-diagnostic-message')).toBeNull();
    expect(host.textContent).not.toContain(row.message);
    const button = host.querySelector<HTMLButtonElement>('.is-orphan-hook .work-card-trigger')!;
    expect(button.getAttribute('aria-expanded')).toBe('false');
    await act(async () => button.click());
    expect(host.querySelector('.work-process-orphan-hook-message')?.textContent).toBe(row.message);
    expect(button.getAttribute('aria-expanded')).toBe('true');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('shows the same human details at both densities and copies the entire retained receipt', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const copy = vi.fn(async () => true);
  const receipt = JSON.stringify(
    { trace_id: 'trace-raw', receipt: Array.from({ length: 45 }, (_, index) => index) },
    null,
    2,
  );
  const row: ToolRowModel = {
    type: 'tool',
    id: 'same-record',
    status: 'error',
    verb: 'Read failed',
    category: 'task',
    icon: 'file-read',
    groupKind: 'task',
    family: 'file',
    toolName: 'read_file',
    target: 'README.md',
    duration: '20ms',
    previewLines: ['ENOENT'],
    diagnostics: [
      { label: 'Args', value: '{"path":"README.md"}' },
      { label: 'Receipt', value: receipt },
    ],
    bodyText: 'README.md',
    diagnosticCaption: 'Read failed',
  };
  const read = async (density: 'normal' | 'compact', scope: string) => {
    await act(async () =>
      root.render(
        createElement(ClipboardContext.Provider, {
          value: copy,
          children: createElement(ScopedWorkDisclosure, { scope, children: createElement(ToolRow, { row, density }) }),
        }),
      ),
    );
    await act(async () => host.querySelector<HTMLButtonElement>('.work-card-trigger')!.click());
    const card = host.querySelector('.work-process-tool-card')!;
    const diagnostics = card.querySelector<HTMLButtonElement>('[aria-label="app.copyDiagnostics"]');
    expect(diagnostics).not.toBeNull();
    await act(async () => diagnostics!.click());
    return {
      detail: card.querySelector('.work-process-tool-card-expand')?.textContent,
      diagnostic: card.querySelector('.work-process-tool-diagnostic')?.textContent,
      buttonCount: card.querySelectorAll('.work-card-trigger').length,
    };
  };
  try {
    const normal = await read('normal', 'normal-record');
    const compact = await read('compact', 'compact-record');
    expect(normal).toEqual(compact);
    expect(normal.detail).toContain('README.md');
    expect(normal.detail).not.toContain('trace-raw');
    expect(copy).toHaveBeenCalledTimes(2);
    expect(copy).toHaveBeenLastCalledWith(`Args: {"path":"README.md"}\nReceipt: ${receipt}`);
    expect(normal.buttonCount).toBe(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('shows the reason for a failed tool with clipped arguments and copies those arguments as diagnostics', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const copy = vi.fn(async () => true);
  const argsPreview = JSON.stringify({
    taskId: 'task_internal',
    status: 'completed',
    result: { summary: 'Long proposed result. '.repeat(100) },
  }).slice(0, 600);
  const error = 'TOOL_SCHEMA_VIOLATION: [task_update] args.result.summary: A verified result is required.';
  const row = createToolRowForPresentation(
    {
      id: 'task-failed',
      toolName: 'task_update',
      status: 'error',
      argsPreview,
      error,
      startedAt: 1,
      completedAt: 2,
    },
    t,
  );
  try {
    if (row.type !== 'tool') throw new Error('Expected a tool row');
    expect(row.target).toBe('');
    await act(async () =>
      root.render(
        createElement(ClipboardContext.Provider, {
          value: copy,
          children: createElement(ScopedWorkDisclosure, { scope: row.id, children: createElement(ToolRow, { row }) }),
        }),
      ),
    );
    await act(async () => host.querySelector<HTMLButtonElement>('.work-card-trigger')!.click());
    expect(host.querySelector('[data-testid="work-process-tool-diagnostic"]')?.textContent).toContain(
      'A verified result is required.',
    );
    expect(host.textContent).not.toContain('task_internal');
    expect(host.querySelector('[data-tooltip*="task_internal"]')).toBeNull();
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[data-testid="work-process-tool-diagnostics"]')!.click(),
    );
    expect(copy).toHaveBeenCalledWith(
      `${t('chat.workProcessArgs')}: ${argsPreview}\n${t('chat.workProcessRawResult')}: ${error}`,
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('keeps completed Hooks in tool detail and shows Hook warnings without changing tool status', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const row: ToolRowModel = {
    type: 'tool',
    id: 'hook-owner',
    status: 'complete',
    verb: 'Ran command',
    category: 'task',
    icon: 'terminal',
    groupKind: 'task',
    family: 'shell',
    toolName: 'shell.command',
    target: '',
    duration: '30ms',
    previewLines: [],
    hookDiagnostics: [
      { id: 'hook-ok', code: 'hook.completed', severity: 'info', message: 'Hook audit: completed', timestamp: 1 },
      { id: 'hook-warn', code: 'hook.failed', severity: 'warning', message: 'Hook inspect: failed', timestamp: 2 },
    ],
  };
  try {
    await act(async () =>
      root.render(
        createElement(ScopedWorkDisclosure, {
          scope: 'hook-card',
          children: createElement(ToolRow, { row, density: 'compact' }),
        }),
      ),
    );
    expect(host.querySelector('.work-process-tool-hook-attention')?.textContent).toBe('Hook inspect: failed');
    expect(host.textContent).not.toContain('Hook audit: completed');
    expect(host.querySelector('.work-process-tool-card')?.classList.contains('status-complete')).toBe(true);
    await act(async () => host.querySelector<HTMLButtonElement>('.work-card-trigger')!.click());
    expect(host.querySelector('.work-process-tool-hook-attention')).toBeNull();
    expect(host.querySelector('.work-process-tool-hook-details')?.textContent).toContain('Hook audit: completed');
    expect(host.querySelector('.work-process-tool-hook-details')?.textContent).toContain('Hook inspect: failed');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
