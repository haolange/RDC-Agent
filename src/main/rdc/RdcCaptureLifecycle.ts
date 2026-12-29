import { AppError } from '@shared/errors/appError';
import type { CaptureReplayState } from '@shared/types/captureReplay';

/** The capture controller never chooses a new device on behalf of the owning session. */
export function selectedCaptureDeviceId(state: Pick<CaptureReplayState, 'replayDeviceId' | 'preparation'>): string {
  const id = state.replayDeviceId ?? state.preparation.targetDeviceId;
  if (!id || state.preparation.phase !== 'ready') {
    throw new AppError('RDC_DEVICE_NOT_PREPARED', 'prepare the session replay device through Capture first.');
  }
  if (state.preparation.targetDeviceId && state.preparation.targetDeviceId !== id) {
    throw new AppError('RDC_DEVICE_BINDING_MISMATCH', 'selected and prepared devices differ.');
  }
  return id;
}
