import { describe, expect, it } from 'vitest';
import { containsSensitiveRequestKey, gpuInvocationRecord } from './GpuInvocationRecord';
describe('main validated invocation metadata', () => {
  it('retains exact native identity injection and deterministic argument fingerprint', () => {
    const record = gpuInvocationRecord('shader_debug.finish', { shader_debug_id: 'h', session_id: 'native' });
    expect(record).toMatchObject({
      kind: 'main-validated-cli-arguments',
      args: { shader_debug_id: 'h', session_id: 'native' },
    });
    expect(record.argsFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(
      gpuInvocationRecord('shader_debug.finish', { session_id: 'native', shader_debug_id: 'h' }).argsFingerprint,
    ).toBe(record.argsFingerprint);
    expect(gpuInvocationRecord('shader_debug.finish', { shader_debug_id: 'other' }).argsFingerprint).not.toBe(
      record.argsFingerprint,
    );
  });
  it('explicitly omits sensitive nested args instead of publishing secret values', () => {
    const record = gpuInvocationRecord('test.call', { list: [{ authorization: 'secret value' }] });
    expect(record).toMatchObject({ argsOmittedReason: 'sensitive-argument-keys' });
    expect(record).not.toHaveProperty('args');
    expect(JSON.stringify(record)).not.toContain('secret value');
    expect(containsSensitiveRequestKey({ offset: 4, shader_debug_id: 'h' })).toBe(false);
  });
});
