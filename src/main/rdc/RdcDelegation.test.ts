import { describe, expect, it } from 'vitest';
import { resolveRdcDelegation } from './RdcDelegation';

describe('resolveRdcDelegation', () => {
  it('grants the delegated lease for the one accepted request', () => {
    expect(resolveRdcDelegation({ rdc: { requiresLease: true } }).requiresLease).toBe(true);
    expect(resolveRdcDelegation(undefined).requiresLease).toBe(false);
  });

  it('refuses any other shape and names the accepted one so the caller can correct it', () => {
    expect(() => resolveRdcDelegation({ rdc: { requiresLease: true, shaderDebug: true } })).toThrow(
      /accepts only \{"rdc":\{"requiresLease":true\}\}; received \{"rdc":\{"requiresLease":true,"shaderDebug":true\}\}/,
    );
  });
});
