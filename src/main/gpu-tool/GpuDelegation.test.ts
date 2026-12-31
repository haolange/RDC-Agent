import { describe, expect, it } from 'vitest';
import { resolveGpuDelegation } from './GpuDelegation';

describe('resolveGpuDelegation', () => {
  it('grants the delegated lease for the one accepted request', () => {
    expect(resolveGpuDelegation({ gpu: { requiresLease: true } }).requiresLease).toBe(true);
    expect(resolveGpuDelegation(undefined).requiresLease).toBe(false);
  });

  it('refuses any other shape and names the accepted one so the caller can correct it', () => {
    expect(() => resolveGpuDelegation({ gpu: { requiresLease: true, shaderDebug: true } })).toThrow(
      /accepts only \{"gpu":\{"requiresLease":true\}\}; received \{"gpu":\{"requiresLease":true,"shaderDebug":true\}\}/,
    );
  });
});
