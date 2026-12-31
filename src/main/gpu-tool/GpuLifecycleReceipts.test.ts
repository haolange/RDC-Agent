import { createHmac } from 'node:crypto';
import { rmSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { createInvestigationHarness, SESSION_ID } from '../testing/investigationTestFixtures';
import { GpuLifecycleReceipts, type GpuLifecycleReceipt } from './GpuLifecycleReceipts';

it('persists a main-signed lifecycle intent and rejects altered or foreign receipts', () => {
  const { resolver, sessionPath } = createInvestigationHarness();
  const receipts = new GpuLifecycleReceipts(resolver, () => 'test-key');
  const value: GpuLifecycleReceipt = {
    event: 'intent',
    sessionId: SESSION_ID,
    projectId: 'p',
    turnId: 't',
    operationId: 'op',
    planUri: 'session://plans/p.md',
    planHash: 'a'.repeat(64),
    recordedAt: 1,
    original: null,
    from: null,
    destination: { inputId: 'input', contentSha256: 'b'.repeat(64), deviceId: 'device' },
  };
  try {
    const ref = receipts.write(value);
    expect(receipts.read(SESSION_ID, ref)).toEqual(value);
    expect(() => new GpuLifecycleReceipts(resolver, () => 'wrong-key').read(SESSION_ID, ref)).toThrow(
      'signature mismatch',
    );
    expect(() => receipts.read(SESSION_ID, { ...ref, expectedHash: `sha256:${'c'.repeat(64)}` })).toThrow();
    expect(() => receipts.write({ ...value, planHash: 'bad' })).toThrow();
  } finally {
    rmSync(sessionPath, { recursive: true, force: true });
  }
});

const lifecyclePoint = (contextId: string) => ({
  inputId: 'input',
  contentSha256: 'b'.repeat(64),
  deviceId: 'device',
  target: null,
  isFinalOutput: false,
  native: {
    contextId,
    leaseVersion: 1,
    replaySessionId: 'replay',
    captureFileId: 'capture',
    eventId: 10,
    replacementCount: 0,
    replacementFingerprint: 'c'.repeat(64),
    processIdentity: {
      status: 'available' as const,
      daemon: { pid: 10, start_generation: 'windows-filetime:1' },
      worker: { pid: 11, start_generation: 'windows-filetime:2' },
    },
  },
});

it('finds an unresolved signed baseline after restart and closes only the matching restored position', () => {
  const { resolver, sessionPath } = createInvestigationHarness();
  const receipts = new GpuLifecycleReceipts(resolver, () => 'test-key');
  const base = {
    sessionId: SESSION_ID,
    projectId: 'p',
    turnId: 't',
    operationId: 'op',
    planUri: 'session://plans/p.md',
    planHash: 'a'.repeat(64),
    recordedAt: 1,
  };
  const original = lifecyclePoint('old');
  try {
    const baseline = receipts.write({ ...base, event: 'baseline', original });
    expect(new GpuLifecycleReceipts(resolver, () => 'test-key').pending(SESSION_ID, 'p')).toMatchObject({
      ref: baseline,
      count: 1,
    });
    receipts.write({
      ...base,
      operationId: 'wrong',
      recordedAt: 2,
      event: 'resolved',
      baseline,
      observed: { ...original, native: { ...original.native, eventId: 11 } },
    });
    expect(receipts.pending(SESSION_ID, 'p')).not.toBeNull();
    receipts.write({
      ...base,
      operationId: 'right',
      recordedAt: 3,
      event: 'resolved',
      baseline,
      observed: { ...original, native: { ...original.native, contextId: 'new', leaseVersion: 2 } },
    });
    expect(receipts.pending(SESSION_ID, 'p')).toBeNull();
    expect(() => new GpuLifecycleReceipts(resolver, () => 'wrong-key').pending(SESSION_ID, 'p')).toThrow(
      'signature mismatch',
    );
  } finally {
    rmSync(sessionPath, { recursive: true, force: true });
  }
});

it('finds the earliest unresolved baseline among those the caller answers for', () => {
  const { resolver, sessionPath } = createInvestigationHarness();
  const receipts = new GpuLifecycleReceipts(resolver, () => 'test-key');
  const sign = (operationId: string, recordedAt: number, contextId: string | null) =>
    receipts.write({
      sessionId: SESSION_ID,
      projectId: 'p',
      turnId: operationId,
      operationId,
      planUri: null,
      planHash: null,
      recordedAt,
      event: 'baseline',
      original: contextId === null ? null : lifecyclePoint(contextId),
    });
  try {
    const before = sign('before-restart', 1, 'context-1');
    const without = sign('no-replay-open', 2, null);
    const open = sign('interrupted', 3, 'context-2');
    expect(receipts.pending(SESSION_ID, 'p')).toMatchObject({ ref: before, count: 3 });
    const onOpen = receipts.pending(SESSION_ID, 'p', (entry) => entry.original?.native.contextId === 'context-2');
    expect(onOpen).toMatchObject({ ref: open, count: 1, latest: { native: { contextId: 'context-2' } } });
    expect(receipts.pending(SESSION_ID, 'p', (_entry, ref) => ref.uri === without.uri)).toMatchObject({ ref: without });
    expect(receipts.pending(SESSION_ID, 'p', () => false)).toBeNull();
  } finally {
    rmSync(sessionPath, { recursive: true, force: true });
  }
});

it('rejects a signed lifecycle body that is not a lifecycle receipt', () => {
  const { resolver, sessionPath } = createInvestigationHarness();
  const body = JSON.stringify({ event: 'intent', sessionId: SESSION_ID });
  const signature = createHmac('sha256', 'test-key').update(body).digest('hex');
  try {
    const written = resolver.write(
      SESSION_ID,
      'session://tool-outputs/gpu-lifecycle-forged.json',
      JSON.stringify({ body, signature }),
      { mimeType: 'application/json' },
    );
    expect(() =>
      new GpuLifecycleReceipts(resolver, () => 'test-key').read(SESSION_ID, {
        uri: written.uri,
        expectedHash: `sha256:${written.hash}`,
      }),
    ).toThrow(expect.objectContaining({ code: 'GPU_LIFECYCLE_RECEIPT_INVALID' }));
  } finally {
    rmSync(sessionPath, { recursive: true, force: true });
  }
});

it('counts signed recovery attempts per turn, input, content and device across store instances', () => {
  const { resolver, sessionPath } = createInvestigationHarness();
  const receipts = new GpuLifecycleReceipts(resolver, () => 'test-key');
  const destination = { inputId: 'input', contentSha256: 'b'.repeat(64), deviceId: 'device' };
  const intent = (operationId: string, target = destination): GpuLifecycleReceipt => ({
    event: 'intent',
    sessionId: SESSION_ID,
    projectId: 'p',
    turnId: operationId === 'op-1' ? 't1' : 't2',
    operationId,
    planUri: 'session://plans/p.md',
    planHash: 'a'.repeat(64),
    recordedAt: 1,
    original: null,
    from: null,
    destination: target,
    recovery: {
      cause: { operation: 'shader_debug.run_to', argsFingerprint: 'e'.repeat(64), code: 'worker_stuck' },
      observed: {
        source: 'daemon',
        daemon: { state: 'alive', pid: 10, start_generation: 'windows-filetime:1' },
        worker: { state: 'exited', pid: 11, start_generation: 'windows-filetime:2' },
        replaySession: null,
      },
      classification: { decision: 'quarantined', code: 'GPU_RECOVERY_PROCESS_UNEXPLAINED', reason: 'unexplained' },
    },
  });
  try {
    const first = receipts.write(intent('op-1'));
    receipts.write({
      event: 'failed',
      sessionId: SESSION_ID,
      projectId: 'p',
      turnId: 't1',
      operationId: 'op-1',
      planUri: 'session://plans/p.md',
      planHash: 'a'.repeat(64),
      recordedAt: 2,
      intent: first,
      code: 'GPU_RECOVERY_PROCESS_UNEXPLAINED',
    });
    receipts.write(intent('op-2'));
    receipts.write(intent('op-3', { ...destination, deviceId: 'other' }));
    const { recovery: _recovery, ...plain } = intent('op-4') as Extract<GpuLifecycleReceipt, { event: 'intent' }>;
    receipts.write(plain);
    const reread = new GpuLifecycleReceipts(resolver, () => 'test-key');
    const read = vi.spyOn(resolver, 'loadSync');
    expect(reread.recoveryAttempts(SESSION_ID, 'p', destination, 't1')).toEqual({ attempts: 1, failed: 1 });
    // Five receipts, each read once.
    expect(new Set(read.mock.calls.map((call) => call[1])).size).toBe(5);
    expect(read).toHaveBeenCalledTimes(5);
    // A new turn starts its own budget; another device and a plain intent are not recoveries of this destination.
    expect(reread.recoveryAttempts(SESSION_ID, 'p', destination, 't2')).toEqual({ attempts: 1, failed: 0 });
  } finally {
    rmSync(sessionPath, { recursive: true, force: true });
  }
});
