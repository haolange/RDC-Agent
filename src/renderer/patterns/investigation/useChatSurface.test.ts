// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorkflowStore } from '../../stores/workflowStore';
import { useChatSurface, type ChatSurfaceState } from './useChatSurface';
import type { ChatSurfaceReadResult } from '@shared/types/investigationVisualReport';
import type { SessionTracePresentation } from '@shared/types/trace';

const surface = (markdown: string): ChatSurfaceReadResult => ({
  ok: true,
  surface: {
    kind: 'chat',
    root: 'text',
    nodes: { text: { type: 'text', markdown, values: {} } },
  },
});
const readySurface = surface('Verified');

const presentation = (sessionId: string, graph = 'graph-first'): SessionTracePresentation =>
  ({
    projectId: 'proj-1',
    sessionId,
    updatedAt: '2026-01-01T00:00:00.000Z',
    rightPanel: {
      tasks: [],
      artifacts: {
        rows: [
          {
            artifactId: 'art-1',
            contentHash: 'hash-1',
            title: 'Record',
            kind: 'observation',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        totalCount: 1,
        storeDegraded: false,
        surfaceRevisions: { graph, visualByReportVersion: {} },
      },
      outputs: { current: [], previous: [] },
      context: {
        task: {
          projectId: 'proj-1',
          projectName: 'proj-1',
          sessionId,
          sessionTitle: sessionId,
          workingDirectory: '.',
          configurationPhase: 'current_turn',
          agentProfile: 'general',
          resources: [],
        },
        rdc: { capture: null, availableCaptures: [], runtime: {}, diagnostics: [] },
      },
    },
  }) as unknown as SessionTracePresentation;

describe('useChatSurface', () => {
  let root: Root | null = null;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useWorkflowStore.getState().reset();
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    document.body.innerHTML = '';
    Reflect.deleteProperty(window, 'electronAPI');
    vi.unstubAllGlobals();
  });

  it('reads by its link immediately, then refreshes when the first graph revision is known', async () => {
    const readSurface = vi.fn().mockResolvedValue(readySurface);
    Object.assign(window, { electronAPI: { investigation: { readSurface } } });
    const seen: ChatSurfaceState[] = [];

    function Probe() {
      const state = useChatSurface('sess-wait', 'session://surface/wait-1');
      seen.push(state);
      return null;
    }

    useWorkflowStore.getState().activateSession('sess-wait');
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(Probe)));

    expect(readSurface).toHaveBeenCalledTimes(1);
    expect(seen.at(-1)?.status).toBe('ready');

    await act(async () => {
      useWorkflowStore.getState().setSessionTracePresentation('sess-wait', presentation('sess-wait'));
    });

    expect(readSurface).toHaveBeenCalledTimes(2);
    expect(seen.at(-1)?.status).toBe('ready');
  });

  it('deduplicates simultaneous surface reads sharing the same key and revision', async () => {
    let resolveRead!: (value: ChatSurfaceReadResult) => void;
    const readSurface = vi.fn(
      () =>
        new Promise<ChatSurfaceReadResult>((resolve) => {
          resolveRead = resolve;
        }),
    );
    Object.assign(window, { electronAPI: { investigation: { readSurface } } });

    function Probe({ slot }: { slot: number }) {
      const state = useChatSurface('sess-dedup', 'session://surface/shared-1');
      return createElement('span', { 'data-slot': slot }, state.status);
    }

    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
      root!.render(createElement('div', null, createElement(Probe, { slot: 1 }), createElement(Probe, { slot: 2 }))),
    );

    expect(readSurface).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveRead(readySurface);
    });
    expect(host.querySelector('[data-slot="1"]')?.textContent).toBe('ready');
    expect(host.querySelector('[data-slot="2"]')?.textContent).toBe('ready');
  });

  it('reads a changed graph while the rail rows are unchanged and keeps the newer response across remounts', async () => {
    const sessionId = 'sess-late-surface';
    let resolveOld!: (value: ChatSurfaceReadResult) => void;
    const readSurface = vi
      .fn()
      .mockReturnValueOnce(new Promise<ChatSurfaceReadResult>((resolve) => (resolveOld = resolve)))
      .mockResolvedValue(surface('Current'));
    Object.assign(window, { electronAPI: { investigation: { readSurface } } });
    useWorkflowStore.getState().activateSession(sessionId);
    useWorkflowStore.getState().setSessionTracePresentation(sessionId, presentation(sessionId));

    function Probe() {
      const state = useChatSurface(sessionId, 'session://surface/late-1');
      const text = state.status === 'ready' ? state.surface.nodes.text : undefined;
      return createElement('span', null, text?.type === 'text' ? text.markdown : state.status);
    }

    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(Probe)));
    expect(host.textContent).toBe('loading');

    await act(async () => {
      useWorkflowStore.getState().setSessionTracePresentation(sessionId, presentation(sessionId, 'graph-second'));
    });
    expect(host.textContent).toBe('Current');

    await act(async () => resolveOld(surface('Stale')));
    await act(async () => root!.render(createElement(Probe, { key: 'new-mount' })));
    expect(host.textContent).toBe('Current');
    expect(readSurface).toHaveBeenCalledTimes(2);
  });
});
