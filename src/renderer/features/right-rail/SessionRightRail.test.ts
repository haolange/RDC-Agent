// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { TASK_STATUS_REASONS } from '@shared/constants/taskStatusReasons';
import { enControl } from '../../i18n/locales/en/control';
import { zhControl } from '../../i18n/locales/zh-CN/control';
import { ContextPanelProvider } from '../../patterns/context-panel/ContextPanelProvider';
import { SessionRightRail } from './SessionRightRail';
import type { ConversationMessage } from '@shared/types/conversation';

const state = vi.hoisted(() => ({
  tracePresentation: null as null | { rightPanel: Record<string, unknown> },
  traceLoad: { status: 'ready' } as { status: 'loading' } | { status: 'ready' } | { status: 'failed'; reason: unknown },
  conversationMessages: [] as ConversationMessage[],
}));
const loadSessionTrace = vi.hoisted(() => vi.fn(async () => undefined));
const emptyProjection = () => ({ rightPanel: { context: {}, tasks: [] } });
vi.mock('../../stores/workflowStore', () => ({
  useWorkflowStore: (select: (value: typeof state) => unknown) => select(state),
}));
vi.mock('../../stores/conversationStore', () => ({
  useConversationStore: (select: (value: typeof state) => unknown) => select(state),
}));
vi.mock('../../stores/sessionTraceLoad', () => ({ loadSessionTrace }));
vi.mock('../../stores/projectStore', () => ({
  useProjectStore: (select: (value: { currentSessionId: string }) => unknown) =>
    select({ currentSessionId: 'session' }),
}));
vi.mock('../../i18n', () => ({
  useI18n: () => ({
    t: (key: string, values?: { done: number; total: number }) =>
      values ? `${key}:${values.done}/${values.total}` : key,
    language: 'en',
  }),
}));

describe('session rail projection composition', () => {
  it('keeps one status marker per task and hides reasons from the compact list', () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      state.tracePresentation = {
        rightPanel: {
          context: {},
          tasks: [
            {
              id: 'started',
              sessionId: 'session',
              order: 0,
              number: 1,
              title: 'Started',
              status: 'cancelled',
              displayState: 'cancelled',
              blockerSummary: TASK_STATUS_REASONS.parentTurnStopped,
            },
            {
              id: 'pending',
              sessionId: 'session',
              order: 1,
              number: 2,
              title: 'Pending',
              status: 'cancelled',
              displayState: 'cancelled',
              blockerSummary: TASK_STATUS_REASONS.createdTurnStopped,
            },
            {
              id: 'custom',
              sessionId: 'session',
              order: 2,
              number: 3,
              title: 'Custom',
              status: 'blocked',
              displayState: 'blocked',
              blockerSummary: '等待用户确认',
            },
          ],
        },
      };
      act(() => root.render(createElement(SessionRightRail)));
      expect(host.textContent).not.toContain('control.rightRail.tasks.reason.parentTurnStopped');
      expect(host.textContent).not.toContain('control.rightRail.tasks.reason.createdTurnStopped');
      expect(host.textContent).not.toContain('等待用户确认');
      expect([...host.querySelectorAll('.right-rail-task-title')].map((el) => el.textContent)).toEqual([
        'Started',
        'Pending',
        'Custom',
      ]);
      expect(host.querySelectorAll('.right-rail-task-row .task-status-marker')).toHaveLength(3);
      for (const [key, zh, en] of [
        [
          'control.rightRail.tasks.reason.parentTurnStopped',
          '主回合已停止，任务执行已结束。',
          'The parent turn stopped and its tasks finished running.',
        ],
        [
          'control.rightRail.tasks.reason.createdTurnStopped',
          '回合已停止，任务尚未开始。',
          'The turn stopped before this task could start.',
        ],
      ] as const) {
        expect(zhControl[key]).toBe(zh);
        expect(enControl[key]).toBe(en);
        expect(host.textContent).not.toContain(zh);
        expect(host.textContent).not.toContain(en);
      }
    } finally {
      act(() => root.unmount());
      state.tracePresentation = null;
      host.remove();
    }
  });

  it('shows the task count from the current projection and removes populated density when cleared', () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      state.tracePresentation = {
        rightPanel: {
          context: {},
          tasks: [
            {
              id: 'done',
              sessionId: 'session',
              order: 0,
              number: 1,
              title: 'Complete title retained',
              status: 'completed',
              displayState: 'completed',
            },
            {
              id: 'live',
              sessionId: 'session',
              order: 1,
              number: 2,
              title: 'Live',
              status: 'in_progress',
              displayState: 'in_progress',
            },
            {
              id: 'cancelled',
              sessionId: 'session',
              order: 2,
              number: 3,
              title: 'Cancelled',
              status: 'cancelled',
              displayState: 'cancelled',
            },
          ],
        },
      };
      act(() => root.render(createElement(SessionRightRail)));
      const progress = host.querySelector('[data-testid="right-rail-tasks"]')!;
      expect(progress.classList.contains('is-populated')).toBe(true);
      // The card's head carries the count once; below it each step is a numbered node in order.
      expect(progress.querySelector('.right-rail-section-meta')?.textContent).toBe('control.rightRail.tasks.count:1/3');
      expect([...progress.querySelectorAll('.task-status-marker-number')].map((node) => node.textContent)).toEqual([
        '1',
        '2',
        '3',
      ]);
      expect(host.querySelectorAll('.right-rail-section.is-populated')).toHaveLength(1);
      expect(progress.textContent).toContain('Complete title retained');
      const title = progress.querySelector<HTMLElement>('.right-rail-task-title')!;
      expect(title.textContent).toBe('Complete title retained');
      expect(title.closest('button')?.dataset.tooltip).toContain('Complete title retained');
      state.tracePresentation = emptyProjection();
      act(() => root.render(createElement(SessionRightRail)));
      expect(progress.classList.contains('is-populated')).toBe(false);
      expect(progress.querySelector('.right-rail-section-meta')).toBeNull();
    } finally {
      act(() => root.unmount());
      state.tracePresentation = null;
      host.remove();
    }
  });

  it('shows one section per tab through empty, populated, degraded and cleared projections', () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div');
    const root = createRoot(host);
    const render = () => act(() => root.render(createElement(SessionRightRail)));
    const tabs = ['tasks', 'artifacts', 'outputs', 'context', 'capture', 'steering'];
    const visit = (onTab: (id: string) => void) =>
      tabs.forEach((id, index) => {
        act(() => host.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index]!.click());
        expect(
          [...host.querySelectorAll('section[data-testid]')].map((node) => node.getAttribute('data-testid')),
        ).toEqual([`right-rail-${id}`]);
        onTab(id);
      });
    try {
      state.tracePresentation = emptyProjection();
      render();
      expect([...host.querySelectorAll('[role="tab"]')].map((node) => node.textContent)).toEqual(
        tabs.map((id) => `control.rightRail.${id}.title`),
      );
      visit(() => expect(host.querySelectorAll('[aria-expanded]')).toHaveLength(0));
      state.tracePresentation = {
        rightPanel: {
          tasks: [
            {
              id: 'task',
              sessionId: 'session',
              order: 1,
              number: 2,
              title: 'A blocked task',
              status: 'blocked',
              displayState: 'blocked',
              blockerSummary: 'Needs input',
            },
          ],
          artifacts: { rows: [], storeDegraded: true, totalCount: 0 },
          outputs: {
            current: [{ id: 'output', displayName: 'A long output name', path: '/output', status: 'failed' }],
            previous: [],
          },
          context: {
            task: {
              resources: [{ id: 'resource', kind: 'skill', label: 'A loaded skill', summary: 'Scope retained' }],
            },
          },
        },
      };
      render();
      visit((id) => {
        if (id === 'tasks') {
          expect(host.textContent).toContain('A blocked task');
          expect(host.textContent).not.toContain('Needs input');
        }
        if (id === 'artifacts') expect(host.textContent).toContain('control.rightRail.artifacts.storeDegraded');
        if (id === 'outputs') {
          expect(host.querySelector('.right-rail-output-missing')?.textContent).toBe(
            'control.rightRail.outputs.missing',
          );
          expect(
            [...host.querySelectorAll('button')].some(
              (button) => button.textContent === 'control.rightRail.outputs.open',
            ),
          ).toBe(false);
        }
        if (id === 'context') expect(host.textContent).toContain('A loaded skill');
      });
      state.tracePresentation = emptyProjection();
      render();
      visit(() => {
        expect(host.textContent).not.toContain('A blocked task');
        expect(host.textContent).not.toContain('A loaded skill');
      });
    } finally {
      act(() => root.unmount());
      state.tracePresentation = null;
    }
  });

  it('offers controls only for the active session and retains settled receipts', () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div');
    const root = createRoot(host);
    const render = () =>
      act(() =>
        root.render(
          createElement(ContextPanelProvider, {
            toolLabel: () => 'Read file',
            children: createElement(SessionRightRail),
          }),
        ),
      );
    const message: ConversationMessage = {
      id: 'assistant',
      agentId: 'general',
      sessionId: 'session',
      projectId: 'project',
      turnId: 'turn',
      role: 'assistant',
      status: 'streaming',
      content: '',
      createdAt: 1,
      workTrace: {
        status: 'running',
        updatedAt: 2,
        blocks: [
          {
            id: 'steering',
            kind: 'user_steering',
            title: 'User input',
            status: 'pending',
            summary: 'Check the shadow pass too.',
            startedAt: new Date(2026, 0, 1, 16, 52).getTime(),
            toolCalls: [],
          },
          {
            id: 'loop',
            kind: 'llm_turn',
            title: 'LLM turn',
            status: 'running',
            startedAt: 1,
            toolCalls: [{ id: 'call', toolName: 'artifact_read', status: 'running', startedAt: 1 }],
          },
        ],
      },
    };
    try {
      state.conversationMessages = [{ ...message, sessionId: 'other-session' }];
      render();
      act(() => host.querySelectorAll<HTMLButtonElement>('[role="tab"]')[5]!.click());
      expect(host.textContent).toContain('control.rightRail.steering.empty');
      state.conversationMessages = [message];
      render();
      expect(host.textContent).toContain('Check the shadow pass too.');
      expect(host.querySelector('textarea')).not.toBeNull();
      expect(host.querySelector('.turn-steering-form')?.nextElementSibling).toBeNull();
      expect(host.textContent).toContain('chat.steeringPending');
      expect(host.querySelector('.turn-steering-panel time')?.textContent).toBe('16:52');
      expect(host.querySelector('.steering-status')?.textContent).toContain('General');
      expect(host.querySelector('.steering-activity')?.textContent).toBe('Read file');
      message.workTrace!.blocks[1]!.toolCalls[0]!.status = 'complete';
      render();
      expect(host.querySelector('.steering-activity')).toBeNull();
      expect(host.querySelector('.turn-steering-panel dl')).toBeNull();
      state.conversationMessages = [{ ...message, status: 'complete' }];
      render();
      expect(host.textContent).not.toContain('Check the shadow pass too.');
      message.workTrace!.blocks[0]!.status = 'complete';
      render();
      expect(host.textContent).toContain('Check the shadow pass too.');
      expect(host.textContent).toContain('chat.steeringDelivered');
      expect(host.textContent).not.toContain('control.rightRail.steering.empty');
      expect(host.querySelector('.turn-steering-panel')?.lastElementChild?.tagName).toBe('OL');
      message.workTrace!.blocks[0]!.status = 'cancelled';
      render();
      expect(host.textContent).toContain('chat.steeringFailed');
      expect(host.querySelector('textarea')).toBeNull();
    } finally {
      act(() => root.unmount());
      state.conversationMessages = [];
    }
  });

  it('holds row placeholders until the first projection and offers a retry when the read failed', () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div');
    const root = createRoot(host);
    const render = () => act(() => root.render(createElement(SessionRightRail)));
    try {
      state.tracePresentation = null;
      state.traceLoad = { status: 'loading' };
      render();
      for (const index of [0, 1, 4]) {
        act(() => host.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index]!.click());
        expect(host.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('control.rightRail.loading');
        expect(host.querySelector('.ui-skeleton-stack.is-shape-row')).not.toBeNull();
        expect(host.querySelector('.right-rail-empty-state')).toBeNull();
      }
      state.traceLoad = { status: 'failed', reason: new Error('read failed') };
      render();
      expect(host.querySelector('[role="status"]')).toBeNull();
      const retry = [...host.querySelectorAll('button')].find((button) => button.closest('[role="alert"]'));
      act(() => retry!.click());
      expect(loadSessionTrace).toHaveBeenCalledWith('session', { force: true });
      // A projection already held stays on screen beside a failed later read.
      state.tracePresentation = emptyProjection();
      render();
      expect(host.querySelector('[role="alert"]')).not.toBeNull();
      expect(host.querySelector('.right-rail-empty-state')).not.toBeNull();
    } finally {
      act(() => root.unmount());
      state.tracePresentation = null;
      state.traceLoad = { status: 'ready' };
      host.remove();
    }
  });
});
