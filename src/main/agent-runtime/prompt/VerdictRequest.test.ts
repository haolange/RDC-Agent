import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { parseStrictVerdict } from './VerdictRequest';

const TestSchema = z.strictObject({ verdict: z.enum(['accept', 'reject']), basis: z.string() });
const fail = (kind: string, message: string) => new Error(`${kind}:${message}`);

describe('parseStrictVerdict', () => {
  it('accepts strict JSON and a single outer markdown json code fence', () => {
    expect(parseStrictVerdict('{"verdict":"accept","basis":"ok"}', TestSchema, fail)).toEqual({
      verdict: 'accept',
      basis: 'ok',
    });
    expect(parseStrictVerdict('```json\n{"verdict":"reject","basis":"missing"}\n```', TestSchema, fail)).toEqual({
      verdict: 'reject',
      basis: 'missing',
    });
  });

  it('rejects prose wrapped around JSON or malformed payloads', () => {
    expect(() =>
      parseStrictVerdict('Here is the JSON:\n```json\n{"verdict":"accept","basis":"ok"}\n```', TestSchema, fail),
    ).toThrow('invalid:');
  });
});
