import { describe, expect, it } from 'vitest';
import { selectedCaptureDeviceId } from './RdcCaptureLifecycle';

describe('capture device selection', () => {
  it('uses the existing prepared Android selection without falling back to Local', () => {
    expect(
      selectedCaptureDeviceId({
        replayDeviceId: null,
        preparation: { targetDeviceId: 'android-1', phase: 'ready', issue: null },
      }),
    ).toBe('android-1');
  });
  it('rejects missing, unready or inconsistent device selection', () => {
    expect(() =>
      selectedCaptureDeviceId({
        replayDeviceId: null,
        preparation: { targetDeviceId: null, phase: 'idle', issue: null },
      }),
    ).toThrow('RDC_DEVICE_NOT_PREPARED');
    expect(() =>
      selectedCaptureDeviceId({
        replayDeviceId: 'android-1',
        preparation: { targetDeviceId: 'android-1', phase: 'failed', issue: null },
      }),
    ).toThrow('RDC_DEVICE_NOT_PREPARED');
    expect(() =>
      selectedCaptureDeviceId({
        replayDeviceId: 'android-1',
        preparation: { targetDeviceId: 'local', phase: 'ready', issue: null },
      }),
    ).toThrow('RDC_DEVICE_BINDING_MISMATCH');
  });
});
