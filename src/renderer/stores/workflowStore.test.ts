import { beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptPushedSessionTrace, loadSessionTrace } from './sessionTraceLoad';
import { useWorkflowStore } from './workflowStore';
import type { SessionTracePresentation } from '@shared/types/trace';

const rightPanel = {
  tasks: [],
  artifacts: { rows: [], totalCount: 0, storeDegraded: false },
  outputs: { current: [], previous: [] },
  context: {
    task: {
      projectId: 'p',
      projectName: 'p',
      sessionId: 's',
      sessionTitle: 's',
      workingDirectory: '.',
      configurationPhase: 'current_turn',
      agentProfile: 'general',
      resources: [],
    },
    rdc: { capture: null, availableCaptures: [], runtime: {}, diagnostics: [] },
  },
} as SessionTracePresentation['rightPanel'];

const presentation = (overrides: Partial<SessionTracePresentation> = {}): SessionTracePresentation => ({
  projectId: 'p',
  sessionId: 's',
  updatedAt: '2026-01-01T00:00:00.000Z',
  rightPanel,
  ...overrides,
});

const slice = () => {
  const state = useWorkflowStore.getState();
  return state.activeSessionId === 's' ? state : state.bySessionId.s;
};

describe('workflowStore', () => {
  beforeEach(() => {
    useWorkflowStore.getState().reset();
    vi.unstubAllGlobals();
  });

  it('skips identical session/updatedAt/rightPanel trace writes even after IPC deserialization', () => {
    const first = presentation();
    useWorkflowStore.getState().setSessionTracePresentation('s', first);
    const afterFirst = slice()?.tracePresentation;
    useWorkflowStore.getState().setSessionTracePresentation('s', JSON.parse(JSON.stringify(first)));
    expect(slice()?.tracePresentation).toBe(afterFirst);
  });

  it('accepts a newer updatedAt or a replaced right panel', () => {
    useWorkflowStore.getState().setSessionTracePresentation('s', presentation());
    const next = presentation({
      updatedAt: '2026-01-01T00:00:01.000Z',
      rightPanel: { ...rightPanel, tasks: [] },
    });
    useWorkflowStore.getState().setSessionTracePresentation('s', next);
    expect(slice()?.tracePresentation).toBe(next);
  });

  it('holds a session in loading until its first projection, and a failed read until the next read begins', () => {
    useWorkflowStore.getState().activateSession('s');
    expect(slice()?.traceLoad).toEqual({ status: 'loading' });
    useWorkflowStore.getState().failSessionTraceLoad('s', new Error('read failed'));
    expect(slice()?.traceLoad.status).toBe('failed');
    useWorkflowStore.getState().beginSessionTraceLoad('s');
    expect(slice()?.traceLoad).toEqual({ status: 'loading' });
    useWorkflowStore.getState().setSessionTracePresentation('s', presentation());
    expect(slice()?.traceLoad).toEqual({ status: 'ready' });
    // A later read that fails keeps the held projection on screen beside the failure.
    useWorkflowStore.getState().failSessionTraceLoad('s', new Error('read failed'));
    expect(slice()?.tracePresentation?.sessionId).toBe('s');
  });

  it('drops a read answer when a push for the same session landed while the read was in flight', async () => {
    let answer!: (value: { presentation: SessionTracePresentation }) => void;
    vi.stubGlobal('window', {
      electronAPI: { trace: { getProjection: () => new Promise((resolve) => (answer = resolve)) } },
    });
    const read = loadSessionTrace('s');
    const pushed = presentation({ updatedAt: '2026-01-01T00:00:02.000Z' });
    acceptPushedSessionTrace(pushed);
    answer({ presentation: presentation({ updatedAt: '2026-01-01T00:00:01.000Z' }) });
    await read;
    expect(slice()?.tracePresentation).toBe(pushed);
  });
});
