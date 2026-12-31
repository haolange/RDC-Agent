import type { ReplayDeviceEntry } from '@shared/types/device';
import type { OpenedCaptureState } from '@shared/types/session';

export interface ConversationGpuHost {
  acquirePreparationLock(sessionId: string, owner: string): void;
  setInteractionLock(sessionId: string, owner: string, locked: boolean): void;
  snapshotOpenedCapture(scope: { projectId: string; sessionId: string }): OpenedCaptureState | null;
  replayDevice(deviceId: string): ReplayDeviceEntry | null;
}

const idleHost: ConversationGpuHost = {
  acquirePreparationLock() {},
  setInteractionLock() {},
  snapshotOpenedCapture() {
    return null;
  },
  replayDevice() {
    return null;
  },
};

let host: ConversationGpuHost = idleHost;

export function registerConversationGpuHost(next: ConversationGpuHost): void {
  host = next;
}

export function conversationGpuHost(): ConversationGpuHost {
  return host;
}
