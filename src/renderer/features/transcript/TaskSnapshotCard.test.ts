// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { WORK_PROCESS_LOCATE_TASK_EVENT, type WorkProcessTaskLocationRequest } from '../../lib/workProcessTaskLocation';
import { TaskSnapshotCard } from './TaskSnapshotCard';
import { ScopedWorkDisclosure } from './ScopedWorkDisclosure';
import { MeasuredWorkRows } from './MeasuredWorkRows';
import { createWorkProcessRowRenderer } from './workProcessRowRenderer';
import { WorkProcessContent } from './WorkProcessContent';
import type { WorkProcessRow } from './workProcessTypes';

vi.mock('../../i18n', () => ({
  useI18n: () => ({
    t: (key: string, values?: { completed?: number; total?: number; title?: string }) =>
      values?.title ? `${key}: ${values.title}` : values ? `${values.completed} / ${values.total} completed` : key,
  }),
}));

const snapshot = (id: string, change?: 'created' | 'updated'): Extract<WorkProcessRow, { type: 'taskSnapshot' }> => ({
  type: 'taskSnapshot',
  id,
  change,
  status: 'complete',
  completed: 1,
  total: 5,
  duration: '0ms',
  items: [
    {
      taskId: 'pending',
      title: 'Long pending task with enough text to wrap on a narrow card',
      status: 'pending',
      order: 0,
      number: 1,
      waitingOn: [{ taskId: 'upstream', title: 'Upstream', reason: 'unfinished' }],
    },
    { taskId: 'current', title: 'Current', status: 'in_progress', order: 1, number: 2 },
    { taskId: 'done', title: 'Done', status: 'completed', order: 2, number: 3 },
    { taskId: 'blocked', title: 'Blocked', status: 'blocked', statusReason: 'Waiting for input', order: 3, number: 4 },
    { taskId: 'cancelled', title: 'Cancelled', status: 'cancelled', order: 4, number: 5 },
  ],
});

it('shows event type, completion count and distinct state icons without a fake duration', () => {
  const html = renderToStaticMarkup(createElement(TaskSnapshotCard, { row: snapshot('new', 'created') }));
  const document = new DOMParser().parseFromString(html, 'text/html');
  expect(document.body.textContent).toContain('chat.workProcessTaskSnapshotCreated');
  expect(document.body.textContent).toContain('1 / 5 completed');
  expect(document.body.textContent).not.toContain('0ms');
  expect(
    document
      .querySelector('.work-process-task-snapshot[data-locate] .work-card-trigger .work-row-title')
      ?.getAttribute('data-text'),
  ).toBe('chat.workProcessTaskSnapshotCreated');
  expect(document.querySelectorAll('.task-status-marker svg')).toHaveLength(5);
  expect(document.querySelector('.task-pending .task-status-marker circle')).not.toBeNull();
  expect(document.querySelector('.task-pending .task-status-marker')?.getAttribute('aria-label')).toBe(
    'chat.taskWaitingDependencies',
  );
  expect(document.querySelector('.task-pending .work-process-task-snapshot-state')?.textContent).toBe(
    'chat.taskWaiting',
  );
  expect(document.querySelector('.task-pending button')?.getAttribute('aria-expanded')).toBe('false');
  expect(document.querySelector('.task-completed .work-process-task-snapshot-state')?.textContent).toBe(
    'chat.workProcessTaskStatus.completed',
  );
  expect(document.querySelector('.task-completed button')).toBeNull();
  expect(document.querySelector('.work-process-task-snapshot-wait')).toBeNull();
  expect(document.querySelectorAll('.task-blocked')).toHaveLength(1);
  expect(document.querySelector('.task-blocked .work-process-task-snapshot-title')?.textContent).toBe('Blocked');
  expect(document.querySelector('.task-completed .work-process-task-snapshot-wait')).toBeNull();
  expect(document.body.textContent).not.toContain('Waiting for input');
  expect(document.querySelector('[data-work-process-task-id="current"]')?.getAttribute('tabindex')).toBe('-1');
  const older = renderToStaticMarkup(createElement(TaskSnapshotCard, { row: snapshot('old') }));
  expect(older).toContain('chat.workProcessTaskSnapshotList');
  expect(older).toContain('Long pending task');
});

it('keeps all snapshots open until the user collapses one and remembers that gesture across remounts', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const render = () =>
    createElement(ScopedWorkDisclosure, {
      scope: 'task-card-test',
      children: createElement(
        'ol',
        null,
        createElement(TaskSnapshotCard, { row: snapshot('created', 'created') }),
        createElement(TaskSnapshotCard, { row: snapshot('updated', 'updated') }),
      ),
    });
  let root = createRoot(host);
  try {
    await act(async () => root.render(render()));
    expect(
      [...host.querySelectorAll('.work-card-trigger')].map((button) => button.getAttribute('aria-expanded')),
    ).toEqual(['true', 'true']);
    await act(async () => root.render(render()));
    expect(
      [...host.querySelectorAll('.work-card-trigger')].map((button) => button.getAttribute('aria-expanded')),
    ).toEqual(['true', 'true']);
    await act(async () => (host.querySelectorAll('.work-card-trigger')[0] as HTMLButtonElement).click());
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(render()));
    expect(
      [...host.querySelectorAll('.work-card-trigger')].map((button) => button.getAttribute('aria-expanded')),
    ).toEqual(['false', 'true']);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('defaults historical cards to open even when they belong to separate turns', () => {
  const section = (
    id: string,
    step: Extract<WorkProcessRow, { type: 'taskSnapshot' }>,
  ): Extract<WorkProcessRow, { type: 'section' }> => ({
    type: 'section',
    id,
    status: 'complete',
    stepCount: 1,
    duration: '',
    steps: [step],
    visibleSteps: [step],
    loopId: id,
  });
  const html = renderToStaticMarkup(
    createElement(WorkProcessContent, {
      presentation: {
        rows: [section('turn-1', snapshot('first', 'created')), section('turn-2', snapshot('second', 'updated'))],
        stepCount: 2,
        toolCount: 0,
        summary: '',
        actionCount: 2,
        failureCount: 0,
        important: false,
      },
      disclosureScope: 'nested-task-test',
      active: false,
    }),
  );
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  expect(
    [...parsed.querySelectorAll('.kind-task-snapshot .work-card-trigger')].map((button) =>
      button.getAttribute('aria-expanded'),
    ),
  ).toEqual(['true', 'true']);
});

it('locates the latest matching history card after windowing has unmounted it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const scrollIntoView = vi.fn();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0));
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  HTMLElement.prototype.scrollIntoView = scrollIntoView;
  const host = document.createElement('div');
  host.className = 'chat-messages';
  Object.defineProperty(host, 'clientHeight', { configurable: true, value: 120 });
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    const rect = originalGetBoundingClientRect.call(this);
    if (this.tagName !== 'OL') return rect;
    return { ...rect, top: -host.scrollTop } as DOMRect;
  };
  document.body.append(host);
  const rows = Array.from({ length: 30 }, (_, index) => snapshot(`history-${index}`, index ? 'updated' : 'created'));
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(ScopedWorkDisclosure, {
          scope: 'task-locator-test',
          children: createElement(MeasuredWorkRows, {
            rows,
            className: 'work-process-steps',
            renderRow: createWorkProcessRowRenderer(undefined, undefined, 'normal'),
          }),
        }),
      ),
    );
    expect(host.querySelector('[data-work-process-block-id="history-29"]')).toBeNull();
    const candidates: WorkProcessTaskLocationRequest['candidates'] = [];
    await act(async () => {
      document.dispatchEvent(
        new CustomEvent<WorkProcessTaskLocationRequest>(WORK_PROCESS_LOCATE_TASK_EVENT, {
          detail: { taskId: 'pending', candidates },
        }),
      );
      candidates.at(-1)?.reveal();
    });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 30));
    });
    expect(candidates).toHaveLength(1);
    expect(host.scrollTop).toBeGreaterThan(0);
    expect(
      host.querySelector('[data-work-process-block-id="history-29"] [data-work-process-task-id="pending"]'),
    ).not.toBeNull();
    expect(scrollIntoView).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    focus.mockRestore();
  }
});

it('numbers each task without spelling out prerequisites in the compact list', () => {
  const row = snapshot('numbered', 'updated');
  const items = row.items.map((item, index) => ({ ...item, number: index + 3 }));
  items[0] = { ...items[0], waitingOn: [{ taskId: 'done', title: 'Done', reason: 'unfinished' }] };
  const document = new DOMParser().parseFromString(
    renderToStaticMarkup(createElement(TaskSnapshotCard, { row: { ...row, items } })),
    'text/html',
  );
  expect([...document.querySelectorAll('.work-process-task-snapshot-number')].map((node) => node.textContent)).toEqual([
    '3',
    '4',
    '5',
    '6',
    '7',
  ]);
  expect(document.body.textContent).not.toContain('chat.taskDependency');
  // A snapshot from before numbers existed falls back to creation position.
  const legacy = new DOMParser().parseFromString(
    renderToStaticMarkup(createElement(TaskSnapshotCard, { row: snapshot('legacy', 'updated') })),
    'text/html',
  );
  expect([...legacy.querySelectorAll('.work-process-task-snapshot-number')].map((node) => node.textContent)).toEqual([
    '1',
    '2',
    '3',
    '4',
    '5',
  ]);
});

it('explains a revalidation failure and follows a dependency inside the same snapshot', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const row = snapshot('review');
  row.items[0] = { ...row.items[0], waitingOn: [{ taskId: 'current', title: 'Current', reason: 'unfinished' }] };
  row.items[3] = {
    ...row.items[3],
    statusReason:
      'Completion requires revalidation: TASK_EXECUTION_REQUIREMENTS: The independent review result reference is unavailable, changed or cannot be verified.',
  };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(TaskSnapshotCard, { row })));
    const blocked = host.querySelector<HTMLButtonElement>('.task-blocked button')!;
    const waiting = host.querySelector<HTMLButtonElement>('.task-pending button')!;
    expect(host.textContent).not.toContain('control.rightRail.tasks.reason.review');
    await act(async () => blocked.click());
    expect(blocked.getAttribute('aria-expanded')).toBe('true');
    expect(host.textContent).toContain('control.rightRail.tasks.reason.review');
    expect(waiting.getAttribute('aria-expanded')).toBe('false');
    await act(async () => blocked.click());
    expect(host.querySelector('.work-process-task-snapshot-reason')).toBeNull();
    await act(async () => waiting.click());
    expect(host.querySelector('.work-process-task-snapshot-wait')?.textContent).toBe(
      'chat.taskDependency.unfinishedNumbered: Current',
    );
    expect(host.textContent).not.toContain('TASK_EXECUTION_REQUIREMENTS');
    await act(async () => host.querySelector<HTMLButtonElement>('button.work-process-task-snapshot-wait')!.click());
    expect(document.activeElement).toBe(host.querySelector('[data-work-process-task-id="current"]'));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
