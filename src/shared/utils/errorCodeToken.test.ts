import { describe, expect, it } from 'vitest';
import { AppError } from '@shared/errors/appError';
import { extractErrorCodeFromError, extractFirstErrorCodeToken, extractLeadingErrorCodeToken } from './errorCodeToken';

describe('errorCodeToken', () => {
  it('extracts leading error codes without guessing ordinary capitalized prose', () => {
    expect(extractLeadingErrorCodeToken('RDC_RESTORE_UNCONFIRMED: cannot observe position')).toBe(
      'RDC_RESTORE_UNCONFIRMED',
    );
    expect(extractLeadingErrorCodeToken('TIMEOUT after 5s')).toBeUndefined();
    expect(extractLeadingErrorCodeToken('ENOENT: missing file')).toBe('ENOENT');
    expect(extractLeadingErrorCodeToken('Something went wrong')).toBeUndefined();
    expect(extractLeadingErrorCodeToken('A capture failed')).toBeUndefined();
  });

  it('extracts only upper-snake error tokens from arbitrary tool error content', () => {
    expect(extractFirstErrorCodeToken('Error: device returned RDC_SWITCH_FAILED during open')).toBe(
      'RDC_SWITCH_FAILED',
    );
    expect(extractFirstErrorCodeToken('ERROR: Could not open A GPU file')).toBeUndefined();
    expect(extractFirstErrorCodeToken('AssertionError: expected true')).toBeUndefined();
    expect(extractFirstErrorCodeToken('RDC_A')).toBe('RDC_A');
  });

  it('extracts codes from structured error instances and leading message prefixes', () => {
    expect(extractErrorCodeFromError(new AppError('RDC_RESTORE_UNCONFIRMED', 'busy'))).toBe('RDC_RESTORE_UNCONFIRMED');
    expect(extractErrorCodeFromError({ code: 'EPERM', message: 'denied' })).toBe('EPERM');
    expect(extractErrorCodeFromError(new Error('RDC_SWITCH_FAILED: unsupported device'))).toBe('RDC_SWITCH_FAILED');
    expect(extractErrorCodeFromError(new Error('Restore failed unexpectedly'))).toBeUndefined();
  });
});
