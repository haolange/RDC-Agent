import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const auxiliary = vi.hoisted(() => ({ executeAuxiliaryRequest: vi.fn() }));
vi.mock('./AuxiliaryRequest', () => ({
  ...auxiliary,
  assistantMessageText: () => '{"verdict":"accept","basis":"ok"}',
}));

import { parseStrictVerdict, requestStrictVerdict, VERDICT_CORRECTION_MAX_CHARS } from './VerdictRequest';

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

describe('requestStrictVerdict', () => {
  it('states why the last reply was refused after the unchanged prefix, within its own share of the budget', async () => {
    auxiliary.executeAuxiliaryRequest.mockResolvedValue({ stopReason: 'stop', content: [] });
    const request = {
      purpose: 'closing-review' as const,
      sessionId: 'session',
      plan: { effectiveModelId: 'm', contextBudgetTokens: 100_000, contextWindowTokens: 100_000 } as never,
      credentialHandle: 'lease',
      reasoning: {} as never,
      stable: [{ id: 'rules', sourcePath: 'rules', content: 'Rules.' }],
      userContent: '{"materials":true}',
      schema: TestSchema,
      maxTokens: 1000,
      timeoutMs: 1000,
      inputCapTokens: 50_000,
      fail,
    };
    await requestStrictVerdict(request);
    await requestStrictVerdict({ ...request, correction: `basis is too long ${'x'.repeat(5000)}` });
    const [first, second] = auxiliary.executeAuxiliaryRequest.mock.calls.map(([sent]) => sent);
    expect(first.userContent).toBe(request.userContent);
    expect(second.userContent.startsWith(`${request.userContent}\n\n# Previous reply refused\nbasis is too long`)).toBe(
      true,
    );
    expect(second.userContent.length - first.userContent.length).toBe(VERDICT_CORRECTION_MAX_CHARS);
    expect(second.promptPlan.segments[0]).toEqual(first.promptPlan.segments[0]);
  });
});
