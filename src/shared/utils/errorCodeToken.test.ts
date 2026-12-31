import { describe, expect, it } from 'vitest';
import { AppError } from '@shared/errors/appError';
import { extractErrorCodeFromError, extractLeadingErrorCodeToken } from './errorCodeToken';

describe('errorCodeToken', () => {
  it('extracts leading error codes without guessing ordinary capitalized prose', () => {
    expect(extractLeadingErrorCodeToken('GPU_RESTORE_UNCONFIRMED: cannot observe position')).toBe(
      'GPU_RESTORE_UNCONFIRMED',
    );
    expect(extractLeadingErrorCodeToken('TIMEOUT after 5s')).toBeUndefined();
    expect(extractLeadingErrorCodeToken('ENOENT: missing file')).toBe('ENOENT');
    expect(extractLeadingErrorCodeToken('Something went wrong')).toBeUndefined();
    expect(extractLeadingErrorCodeToken('A capture failed')).toBeUndefined();
  });

  it('extracts codes from structured error instances and leading message prefixes', () => {
    expect(extractErrorCodeFromError(new AppError('GPU_RESTORE_UNCONFIRMED', 'busy'))).toBe('GPU_RESTORE_UNCONFIRMED');
    expect(extractErrorCodeFromError({ code: 'EPERM', message: 'denied' })).toBe('EPERM');
    expect(extractErrorCodeFromError(new Error('GPU_SWITCH_FAILED: unsupported device'))).toBe('GPU_SWITCH_FAILED');
    expect(extractErrorCodeFromError(new Error('Restore failed unexpectedly'))).toBeUndefined();
  });
});
