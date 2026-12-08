import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  getProjection: vi.fn(),
  begin: vi.fn(),
  set: vi.fn(),
  fail: vi.fn(),
}));

vi.mock('./workflowStore', () => ({
  useWorkflowStore: {
    getState: () => ({
      beginSessionTraceLoad: state.begin,
      setSessionTracePresentation: state.set,
      failSessionTraceLoad: state.fail,
    }),
  },
}));

import { forgetSessionTrace, loadSessionTrace } from './sessionTraceLoad';

describe('loadSessionTrace', () => {
  it('coalesces duplicate non-forced reads and lets force supersede an in-flight read', async () => {
    forgetSessionTrace('sess_1');
    let resolveStale!: (v: { presentation: { sessionId: string; version: number } }) => void;
    let resolveFresh!: (v: { presentation: { sessionId: string; version: number } }) => void;
    state.getProjection
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStale = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFresh = resolve;
          }),
      );
    (globalThis as unknown as { window: unknown }).window = {
      electronAPI: { trace: { getProjection: state.getProjection } },
    };

    const p1 = loadSessionTrace('sess_1');
    const p2 = loadSessionTrace('sess_1');
    expect(p2).toBe(p1);
    expect(state.getProjection).toHaveBeenCalledTimes(1);

    const forced = loadSessionTrace('sess_1', { force: true });
    expect(forced).not.toBe(p1);
    expect(state.getProjection).toHaveBeenCalledTimes(2);

    resolveFresh({ presentation: { sessionId: 'sess_1', version: 2 } });
    await forced;
    resolveStale({ presentation: { sessionId: 'sess_1', version: 1 } });
    await p1;

    expect(state.set).toHaveBeenCalledTimes(1);
    expect(state.set).toHaveBeenCalledWith('sess_1', { sessionId: 'sess_1', version: 2 });
  });
});
