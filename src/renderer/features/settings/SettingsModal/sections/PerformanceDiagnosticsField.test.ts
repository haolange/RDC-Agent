import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ClipboardContext } from '../../../../lib/clipboard';
import { PerformanceDiagnosticsField } from './PerformanceDiagnosticsField';
import type { PerformanceDiagnostics } from '@shared/types/performanceDiagnostics';

const minute = { endedAt: 0, p50Ms: 1, p99Ms: 9.5, maxMs: 30, stalls: 1 };
const diagnostics: PerformanceDiagnostics = {
  capturedAt: Date.UTC(2026, 0, 1),
  uptimeMs: 65_000,
  mainMemory: { rssBytes: 0, heapUsedBytes: 0, heapTotalBytes: 0, externalBytes: 0, arrayBuffersBytes: 0 },
  processes: [{ type: 'Browser', workingSetKb: 2048, peakWorkingSetKb: 4096 }],
  eventLoop: {
    current: minute,
    minutes: [{ ...minute, p99Ms: 48 }],
    stalls: [{ at: Date.UTC(2026, 0, 1), stallMs: 72, label: 'trace.persist', operationMs: 70 }],
  },
  storage: {
    sync: { writes: 3, bytes: 3 * 1024 * 1024, fsyncs: 3 },
    async: { writes: 0, bytes: 0, fsyncs: 0 },
    appends: { writes: 0, bytes: 0, fsyncs: 0 },
    latest: { requested: 0, superseded: 0, failed: 0 },
    directorySyncs: 3,
    renameRetries: 0,
    delegations: [],
    requestSnapshots: [],
  },
};
vi.mock('../../../../platform/performanceDiagnostics', () => ({ readPerformanceDiagnostics: async () => diagnostics }));
vi.mock('../../../../i18n', () => ({ useI18n: () => ({ language: 'en', t: (key: string) => key }) }));

afterEach(() => {
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

it('measures when asked and copies the headline numbers with the full measurement', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const copied: string[] = [];
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(
          ClipboardContext.Provider,
          { value: async (text: string) => (copied.push(text), true) },
          createElement(PerformanceDiagnosticsField),
        ),
      ),
    );
    const button = host.querySelector<HTMLButtonElement>('[data-testid="settings-performance-diagnostics"] button')!;
    expect(button.textContent).toBe('app.copyDiagnostics');

    await act(async () => button.click());
    expect(copied).toHaveLength(1);
    expect(copied[0]).toContain('Event loop, worst minute p99: 48 ms');
    expect(copied[0]).toContain('Latest stall: 2026-01-01T00:00:00.000Z 72 ms (trace.persist)');
    expect(copied[0]).toContain('Sync writes: 3 (3.0 MiB, 3 fsync)');
    expect(copied[0]).toContain(`Raw: ${JSON.stringify(diagnostics)}`);
    expect(button.textContent).toBe('app.copied');
  } finally {
    act(() => root.unmount());
  }
});
