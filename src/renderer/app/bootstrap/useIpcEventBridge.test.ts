// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAppSettingsStore } from '../../stores/appSettingsStore';
import { useConversationStore } from '../../stores/conversationStore';
import { useProjectStore } from '../../stores/projectStore';
import { useIpcEventBridge, useSyncCapturesFromSnapshot } from './useIpcEventBridge';
import type { ConversationMessage, ConversationStreamEvent } from '@shared/types/conversation';

const message = (overrides: Partial<ConversationMessage> = {}): ConversationMessage => ({
  id: 'msg-1',
  turnId: 'turn-1',
  sessionId: 'session-a',
  projectId: 'project-1',
  role: 'assistant',
  content: 'chunk-1',
  status: 'streaming',
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useConversationStore.getState().reset();
  useProjectStore.setState({
    currentProject: { projectId: 'project-1' } as never,
    currentSessionId: 'session-a',
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: undefined });
});

it('keeps IPC subscriptions and conversation stream alive across session switches', async () => {
  let streamListener: ((event: ConversationStreamEvent) => void) | null = null;
  const offEvent = vi.fn();
  const getOpenedState = vi.fn(async () => null);
  const getContext = vi.fn(async () => null);

  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      on: vi.fn(),
      off: vi.fn(),
      conversation: {
        onEvent: (fn: (event: ConversationStreamEvent) => void) => {
          streamListener = fn;
        },
        offEvent,
        getMessageSnapshot: vi.fn(async () => null),
      },
      context: { get: getContext },
      capture: { getOpenedState },
      device: { list: vi.fn(async () => ({ devices: [], activeRemote: null })) },
      runtime: { getPermissionState: vi.fn(async () => ({ mode: 'default', revision: 1 })) },
      events: {
        onPermissionStateChanged: () => vi.fn(),
        onSessionRecordChanged: () => vi.fn(),
        onRunUsageChanged: () => vi.fn(),
        onTraceProjectionChanged: () => vi.fn(),
        onContextChanged: () => vi.fn(),
        onToolExecutionComplete: () => vi.fn(),
        onCaptureStatusChanged: () => vi.fn(),
        onEvidenceEventAdded: () => vi.fn(),
        onRunStatusChanged: () => vi.fn(),
        onDeviceStatusChanged: () => vi.fn(),
        onProjectInputsChanged: () => vi.fn(),
        onProjectInputsError: () => vi.fn(),
        onOpenedCaptureStateChanged: () => vi.fn(),
        onRuntimeLogAppended: () => vi.fn(),
        onAppThemeChanged: () => vi.fn(),
        onShellCommand: () => vi.fn(),
      },
    },
  });

  useAppSettingsStore.getState();
  function BridgeHost() {
    const syncCapturesFromSnapshot = useSyncCapturesFromSnapshot();
    useIpcEventBridge({
      syncCapturesFromSnapshot,
      setSettingsModalOpen: vi.fn(),
      setWindowMaximized: vi.fn(),
      t: (key) => key,
    });
    return null;
  }

  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => {
    useConversationStore.getState().activateSession('session-a');
    root.render(createElement(BridgeHost));
  });
  expect(offEvent).not.toHaveBeenCalled();
  expect(getContext).toHaveBeenCalledWith({ projectId: 'project-1', sessionId: 'session-a' });

  await act(async () => {
    useProjectStore.getState().setCurrentSessionId('session-b');
    useConversationStore.getState().activateSession('session-b');
  });
  // Session switch must NOT tear down conversation stream listeners, only hydrate captures for session-b.
  expect(offEvent).not.toHaveBeenCalled();
  expect(getContext).toHaveBeenCalledWith({ projectId: 'project-1', sessionId: 'session-b' });

  await act(async () => {
    streamListener?.({
      type: 'message_completed',
      sessionId: 'session-a',
      turnId: 'turn-1',
      message: message({ content: 'finished while in background', status: 'complete', updatedAt: 2 }),
    });
  });

  expect(useConversationStore.getState().bySessionId['session-a']?.allConversationMessages[0]?.content).toBe(
    'finished while in background',
  );

  await act(async () => root.unmount());
  expect(offEvent).toHaveBeenCalledOnce();
});
