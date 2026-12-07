import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { RequestSnapshotsField } from './RequestSnapshotsField';

const snapshots = vi.hoisted(() => ({
  readRequestSnapshotUsage: vi.fn(async () => ({ bytes: 5 * 1024 * 1024 })),
  clearRequestSnapshots: vi.fn(async () => ({ bytes: 0 })),
}));
const failures = vi.hoisted(() => ({ failure: vi.fn() }));
vi.mock('../../../../platform/requestSnapshots', () => snapshots);
vi.mock('../../../../stores/notificationStore', () => ({ notify: failures }));
vi.mock('../../../../i18n', () => ({
  useI18n: () => ({
    language: 'en',
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key} ${JSON.stringify(params)}` : key),
  }),
}));

afterEach(() => {
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function renderField() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(RequestSnapshotsField)));
  const row = host.querySelector('[data-testid="settings-request-snapshots"]')!;
  return { root, row, clear: row.querySelector<HTMLButtonElement>('button')! };
}

it('shows what the request snapshots occupy and clears them', async () => {
  const { root, row, clear } = await renderField();
  try {
    expect(row.textContent).toContain('settings.requestSnapshotsSummary {"size":"5 MB"}');
    await act(async () => clear.click());
    expect(snapshots.clearRequestSnapshots).toHaveBeenCalledOnce();
    expect(row.textContent).toContain('settings.requestSnapshotsNone');
    expect(clear.disabled).toBe(true);
  } finally {
    act(() => root.unmount());
  }
});

it('keeps the size and says why when a running conversation refuses the clear', async () => {
  const refused = Object.assign(new Error('busy'), { code: 'REQUEST_SNAPSHOTS_BUSY' });
  snapshots.clearRequestSnapshots.mockRejectedValueOnce(refused);
  const { root, row, clear } = await renderField();
  try {
    await act(async () => clear.click());
    expect(failures.failure).toHaveBeenCalledWith(
      refused,
      expect.any(Function),
      'settings.requestSnapshotsClearFailed',
    );
    expect(row.textContent).toContain('settings.requestSnapshotsSummary {"size":"5 MB"}');
    expect(clear.disabled).toBe(false);
  } finally {
    act(() => root.unmount());
  }
});
