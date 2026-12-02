import { afterEach, expect, it, vi } from 'vitest';
import { useRuntimePermissionStore as store } from '../../stores/runtimePermissionStore';
import { subscribePermissionState } from './permissionSubscriptions';
import type { ElectronAPI } from '@shared/types/electron';
import type { RuntimePermissionState } from '@shared/types/runtimePermission';

afterEach(() => {
  store.setState({ snapshot: null, pendingMode: null, error: false });
});

it('subscribes before the query and ignores its older response and updates after disposal', async () => {
  store.setState({ snapshot: null });
  const order: string[] = [];
  let listener!: (state: RuntimePermissionState) => void;
  let resolve!: (state: RuntimePermissionState) => void;
  const pending = new Promise<RuntimePermissionState>((yes) => {
    resolve = yes;
  });
  const unsubscribe = vi.fn();
  const api = {
    events: {
      onPermissionStateChanged: (fn: typeof listener) => {
        order.push('subscribe');
        listener = fn;
        return unsubscribe;
      },
    },
    runtime: {
      getPermissionState: () => {
        order.push('query');
        return pending;
      },
    },
  } as unknown as ElectronAPI;
  const dispose = subscribePermissionState(api);
  expect(order).toEqual(['subscribe', 'query']);
  listener({ mode: 'full-access', revision: 2 });
  resolve({ mode: 'default', revision: 1 });
  await pending;
  expect(store.getState().snapshot).toEqual({ mode: 'full-access', revision: 2 });
  dispose();
  listener({ mode: 'custom', revision: 3 });
  expect(store.getState().snapshot?.revision).toBe(2);
  expect(unsubscribe).toHaveBeenCalledOnce();
});
