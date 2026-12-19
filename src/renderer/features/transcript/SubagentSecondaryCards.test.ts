// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ClipboardContext } from '../../lib/clipboard';
import { DelegationTaskDocument } from './DelegationTaskDocument';
import { ScopedWorkDisclosure } from './ScopedWorkDisclosure';
import { SubagentCallDetails } from './SubagentCallDetails';
import type { DelegationTraceHeader } from '@shared/types/delegationTrace';

vi.mock('../../i18n', () => ({
  useI18n: () => ({ t: (key: string, values?: { count: number }) => `${key}${values ? `:${values.count}` : ''}` }),
}));
vi.mock('../../patterns/Markdown/MessageMarkdown', () => ({
  MessageMarkdown: ({ content }: { content: string }) => React.createElement('p', null, content),
}));

const taskText = JSON.stringify({
  capsule: {
    task: 'Inspect the workspace.',
    goal: 'Inspect the workspace.',
    scope: 'Read only.',
    outputRequirements: 'List names.',
    stopConditions: [],
    acceptedFacts: [{ statement: 'Root exists.', qualification: '', sourceRefs: [] }],
    hypotheses: [],
    challengeRefs: [],
    inputArtifactRefs: [],
    negativePaths: [],
    requiredSkillIds: [],
    profile: 'general',
    budget: { maxToolCalls: 0, maxWallTimeMs: 0, maxSubagents: 0 },
  },
  completionRequirements: [],
});

const header: DelegationTraceHeader = {
  parentToolCallId: 'parent',
  task: 'Inspect the workspace.',
  taskLength: 22,
  taskAvailable: true,
  invocationAvailable: true,
  parentReceiptAvailable: false,
  sentPromptAvailable: true,
  profile: 'general',
  mode: 'wait',
  executionId: 'execution-long-identifier',
  generation: 1,
  taskId: 'task-1',
  childSessionId: 'child',
  status: 'complete',
  startedAt: 1,
  updatedAt: 2,
  total: 0,
  revision: 1,
};

it('keeps task facts and constraints in separate folds with independent bodies', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const Harness = () => {
    const [factsOpen, setFactsOpen] = React.useState(false);
    const [constraintsOpen, setConstraintsOpen] = React.useState(false);
    return React.createElement(DelegationTaskDocument, {
      text: taskText,
      factsOpen,
      constraintsOpen,
      toggle: (fold) =>
        fold === 'factsOpen' ? setFactsOpen((value) => !value) : setConstraintsOpen((value) => !value),
    });
  };
  try {
    await act(async () => root.render(React.createElement(Harness)));
    const cards = host.querySelectorAll<HTMLElement>('.work-delegation-document > .variant-fold');
    expect(cards).toHaveLength(2);
    expect(host.textContent?.split('Inspect the workspace.')).toHaveLength(2);
    expect(cards[0].querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
    expect(cards[0].textContent).not.toContain('Root exists.');
    expect(cards[1].textContent).toContain('chat.subagentBudgetChildren:0');
    await act(async () => cards[0].querySelector('button')!.click());
    expect(cards[0].querySelector('.work-disclosure-body')?.textContent).toContain('Root exists.');
    expect(cards[1].querySelector('.work-disclosure-body')).toBeNull();
    await act(async () => cards[1].querySelector('button')!.click());
    expect(cards[1].querySelector('.work-disclosure-body')?.textContent).toContain('chat.subagentBudgetChildren:0');
    expect(cards[0].querySelector('.work-disclosure-body')?.textContent).toContain('Root exists.');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('copies paged diagnostics only on request and lets a reader open the sent prompt separately', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const read = vi.fn(async (request: { kind: string; offset: number }) =>
    request.kind === 'invocation'
      ? {
          text: request.offset === 0 ? '{"task":' : '"Inspect"}',
          nextOffset: request.offset === 0 ? 8 : null,
          total: 18,
        }
      : { text: 'Investigate the actual workspace.', nextOffset: null, total: 33 },
  );
  const copy = vi.fn(async () => true);
  vi.stubGlobal('electronAPI', { conversation: { getDelegationContent: read } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        React.createElement(ClipboardContext.Provider, {
          value: copy,
          children: React.createElement(ScopedWorkDisclosure, {
            scope: 'session:parent:details',
            children: React.createElement(SubagentCallDetails, {
              header,
              sessionId: 'session',
              parentToolCallId: 'parent',
            }),
          }),
        }),
      ),
    );
    expect(read).not.toHaveBeenCalled();
    const diagnostics = [...host.querySelectorAll('button')].find(
      (button) => button.textContent === 'app.copyDiagnostics',
    );
    await act(async () => diagnostics!.click());
    expect(read.mock.calls.map(([request]) => [request.kind, request.offset])).toEqual([
      ['invocation', 0],
      ['invocation', 8],
    ]);
    expect(copy).toHaveBeenCalledWith(expect.stringContaining('chat.subagentInvocation: {"task":"Inspect"}'));
    expect(copy).toHaveBeenCalledWith(expect.stringContaining('execution-long-identifier'));
    expect(host.textContent).not.toMatch(/execution-long-identifier|\{"task"/u);
    // What was sent is a section row of the card, like the work process and the final reply, not a box of its own.
    expect(host.querySelector('.work-disclosure')?.classList.contains('variant-section')).toBe(true);
    await act(async () => host.querySelector<HTMLButtonElement>('.work-disclosure-header')!.click());
    expect(host.querySelector('.work-disclosure-body')?.textContent).toContain('Investigate the actual workspace.');
    expect(read.mock.calls.map(([request]) => request.kind)).toEqual(['invocation', 'invocation', 'sent_prompt']);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
