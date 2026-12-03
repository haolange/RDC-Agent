// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useConversationStore } from '../../stores/conversationStore';
import { useProjectStore } from '../../stores/projectStore';
import { useWorkflowStore } from '../../stores/workflowStore';
import { useSessionSurfaceBootstrap } from './useSessionSurfaceBootstrap';
import type { SessionTracePresentation } from '@shared/types/trace';

const presentation = {
  projectId: 'project-1',
  sessionId: 'session-new',
  updatedAt: '2026-01-01T00:00:00.000Z',
  rightPanel: {
    tasks: [],
    artifacts: { rows: [], totalCount: 0, storeDegraded: false },
    outputs: { current: [], previous: [] },
  },
} as unknown as SessionTracePresentation;

function Harness() {
  useSessionSurfaceBootstrap(true);
  return null;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useConversationStore.getState().reset();
  useWorkflowStore.getState().reset();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      workflow: {
        getState: vi.fn(async () => null),
        getRunUsage: vi.fn(async () => ({ usage: null, stale: false })),
      },
      trace: { getProjection: vi.fn(async () => ({ presentation })) },
      conversation: { getHistory: vi.fn(async () => ({ messages: [], branchState: null, planReview: null })) },
      runtimeLog: { list: vi.fn(async () => ({ entries: [] })) },
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: undefined });
});

it('shows the projection of a session that became current without the opener, as the first send makes one', async () => {
  // The first send sets the current session while every session store still shows the project-only selection.
  useProjectStore.setState({ currentProject: { projectId: 'project-1' } as never, currentSessionId: 'session-new' });
  expect(useWorkflowStore.getState().activeSessionId).toBeNull();

  const root = createRoot(document.createElement('div'));
  await act(async () => {
    root.render(createElement(Harness));
  });

  const workflow = useWorkflowStore.getState();
  expect(workflow.activeSessionId).toBe('session-new');
  expect(workflow.traceLoad).toEqual({ status: 'ready' });
  expect(workflow.tracePresentation).toBe(presentation);
  act(() => root.unmount());
});
