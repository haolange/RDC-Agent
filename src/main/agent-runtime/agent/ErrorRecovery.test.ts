/**
 * ErrorRecovery 单元测试。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  parseRetryAfterMs,
  ProviderEmptyStreamError,
  ProviderHttpError,
  ProviderTimeoutError,
  ProviderWireFailureError,
} from '../providers/internal/http';
import { AgentRecoveryAbortError, ErrorRecovery, MAX_RETRY_AFTER_MS } from './ErrorRecovery';
import type { Model } from '../core/types';

const PRIMARY: Model = {
  id: 'primary',
  name: 'Primary',
  provider: 'test',
  api: 'anthropic' as Model['api'],
  contextWindow: 128000,
  maxTokens: 4096,
  reasoning: false,
  vision: false,
};
const FALLBACK: Model = {
  id: 'fallback',
  name: 'Fallback',
  provider: 'test',
  api: 'anthropic' as Model['api'],
  contextWindow: 64000,
  maxTokens: 2048,
  reasoning: false,
  vision: false,
};

function makeErr(message: string, status?: number): Error {
  const err = new Error(message);
  if (status !== undefined) {
    (err as unknown as Record<string, unknown>).status = status;
  }
  return err;
}

describe('ErrorRecovery', () => {
  let recovery: ErrorRecovery;

  beforeEach(() => {
    recovery = new ErrorRecovery({
      primaryModel: PRIMARY,
      fallbackModel: FALLBACK,
    });
  });

  describe('classifyError', () => {
    it('应识别 context_length_exceeded 为 prompt_too_long', () => {
      expect(recovery.classifyError(makeErr('context_length_exceeded error'))).toBe('prompt_too_long');
    });

    it.each([
      'Your input exceeds the context window of this model. Please adjust your input and try again.',
      'The input token count exceeds the maximum number of tokens allowed (1048576); input token count: 1791301.',
      'prompt is too long: 211606 tokens > 200000 maximum',
    ])('应把各家自己的超长说法识别为 prompt_too_long：%s', (message) => {
      expect(recovery.classifyError(makeErr(message, 400))).toBe('prompt_too_long');
    });

    it('应识别 context length 为 prompt_too_long', () => {
      expect(recovery.classifyError(makeErr('maximum context length exceeded'))).toBe('prompt_too_long');
    });

    it('应识别 429 为 rate_limit', () => {
      expect(recovery.classifyError(makeErr('Too Many Requests', 429))).toBe('rate_limit');
    });

    it('应识别 rate limit 文本为 rate_limit', () => {
      expect(recovery.classifyError(makeErr('rate limit exceeded'))).toBe('rate_limit');
    });

    it('应识别 529 为 overloaded', () => {
      expect(recovery.classifyError(makeErr('Service Unavailable', 529))).toBe('overloaded');
    });

    it('应识别 503 为 overloaded', () => {
      expect(recovery.classifyError(makeErr('Server Error', 503))).toBe('overloaded');
    });

    it('应识别 overloaded 文本为 overloaded', () => {
      expect(recovery.classifyError(makeErr('server overloaded'))).toBe('overloaded');
    });

    it('应识别 at capacity / high demand 为 overloaded', () => {
      expect(
        recovery.classifyError(
          makeErr('The model is currently at capacity due to high demand. Please try again in a few minutes'),
        ),
      ).toBe('overloaded');
    });

    it('ProviderWireFailureError 容量不足应分类为 overloaded', () => {
      const error = new ProviderWireFailureError(
        'openai-responses',
        'The model is currently at capacity due to high demand. Please try again in a few minutes',
        { bodyText: '{"type":"error","message":"The model is currently at capacity due to high demand."}' },
      );
      expect(recovery.classifyError(error)).toBe('overloaded');
    });

    it('应识别 401 为 auth_error', () => {
      expect(recovery.classifyError(makeErr('Unauthorized', 401))).toBe('auth_error');
    });

    it('应识别 403 为 auth_error', () => {
      expect(recovery.classifyError(makeErr('Forbidden', 403))).toBe('auth_error');
    });

    it('应识别 invalid api key 为 auth_error', () => {
      expect(recovery.classifyError(makeErr('invalid api key'))).toBe('auth_error');
    });

    it('应识别 ECONNREFUSED 为 network_error', () => {
      expect(recovery.classifyError(makeErr('ECONNREFUSED'))).toBe('network_error');
    });

    it('应识别 ETIMEDOUT 为 network_error', () => {
      expect(recovery.classifyError(makeErr('ETIMEDOUT'))).toBe('network_error');
    });

    it('undici 的 fetch failed（错误码在 cause 上）应分类为 network_error 并重试', () => {
      const failed = new TypeError('fetch failed', {
        cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
      });
      expect(recovery.classifyError(failed)).toBe('network_error');
      expect(recovery.decide(failed).type).toBe('retry');
    });

    it('应识别 AbortError 为 network_error', () => {
      expect(recovery.classifyError(makeErr('AbortError: aborted'))).toBe('network_error');
    });

    it('应识别 500+ 为 server_error', () => {
      expect(recovery.classifyError(makeErr('Internal Error', 500))).toBe('server_error');
    });

    it('真实 HTTP 5xx ProviderHttpError 应分类为 server_error', () => {
      expect(recovery.classifyError(new ProviderHttpError('openai-responses', 500, 'upstream exploded'))).toBe(
        'server_error',
      );
    });

    it('ProviderEmptyStreamError 应分类为 empty_stream 而不是 server_error', () => {
      expect(recovery.classifyError(new ProviderEmptyStreamError('openai-responses'))).toBe('empty_stream');
    });

    it('PROVIDER_STREAM_EMPTY code 应分类为 empty_stream', () => {
      const error = makeErr('Provider stream ended without assistant output or structured tool call.');
      (error as { code?: string }).code = 'PROVIDER_STREAM_EMPTY';
      expect(recovery.classifyError(error)).toBe('empty_stream');
    });

    it('应识别 internal server 文本为 server_error', () => {
      expect(recovery.classifyError(makeErr('internal server error'))).toBe('server_error');
    });

    it('未识别的错误应返回 unknown', () => {
      expect(recovery.classifyError(makeErr('something weird happened'))).toBe('unknown');
    });

    it('ProviderStreamProtocolError 应分类为 stream_protocol', () => {
      const error = makeErr('Provider emitted delta after closing virtual:reasoning.');
      error.name = 'ProviderStreamProtocolError';
      (error as { code?: string }).code = 'PROVIDER_STREAM_BLOCK_CLOSED';
      expect(recovery.classifyError(error)).toBe('stream_protocol');
    });

    it('应从消息中提取 status code', () => {
      expect(recovery.classifyError(makeErr('HTTP 429 error'))).toBe('rate_limit');
    });
  });

  describe('isPromptTooLong', () => {
    it('prompt too long 错误应返回 true', () => {
      expect(recovery.isPromptTooLong(makeErr('context_length_exceeded'))).toBe(true);
    });

    it('其他错误应返回 false', () => {
      expect(recovery.isPromptTooLong(makeErr('network error'))).toBe(false);
    });
  });

  describe('provider timeouts', () => {
    it('keeps retrying a timeout that fired before any output', () => {
      const timeout = new ProviderTimeoutError('openai', 'first-byte', 20_000, false);
      expect(recovery.classifyError(timeout)).toBe('network_error');
      expect(recovery.decide(timeout).type).toBe('retry');
    });

    it('does not retry a timeout that fired after the stream produced output, and says why', () => {
      const timeout = new ProviderTimeoutError('openai', 'idle', 60_000, true);
      const action = recovery.decide(timeout);

      expect(action).toEqual({ type: 'abort', reason: 'provider stream idle timeout after output; not retried' });
      expect(recovery.getState().recoveryCount).toBe(0);
    });

    it('sees the timeout through a wrapping error and reports a single attempt on its abort error', () => {
      const wrapped = new Error('request failed', { cause: new ProviderTimeoutError('openai', 'idle', 60_000, true) });
      const action = recovery.decide(wrapped);
      expect(action.type).toBe('abort');

      const abort = recovery.createAbortError(wrapped, 'x');
      expect(abort).toMatchObject({ recoveryCategory: 'network_error', attempts: 1, maxAttempts: 1 });
    });

    it('keeps the full attempt budget on the abort error of a timeout before output', () => {
      const timeout = new ProviderTimeoutError('openai', 'first-byte', 20_000, false);
      expect(recovery.createAbortError(timeout, 'x').maxAttempts).toBe(4);
    });
  });

  describe('decide', () => {
    it('stop_reason === length 且未压缩时应返回 reactive_compact', () => {
      const action = recovery.decide(null, 'length');
      expect(action.type).toBe('reactive_compact');
    });

    it('stop_reason === length 且已压缩时应返回 continue_prompt', () => {
      recovery.markReactiveCompactAttempted();
      const action = recovery.decide(null, 'length');
      expect(action.type).toBe('continue_prompt');
    });

    it('stop_reason === length 且恢复次数耗尽应 abort', () => {
      recovery.markReactiveCompactAttempted();
      recovery.noteRetryAttempt();
      const action = recovery.decide(null, 'length');
      expect(action.type).toBe('abort');
    });

    it('无 error 且无 stop_reason 应 abort', () => {
      const action = recovery.decide(null);
      expect(action.type).toBe('abort');
    });

    it('rate_limit 应返回 retry', () => {
      const action = recovery.decide(makeErr('rate limit', 429));
      expect(action.type).toBe('retry');
      if (action.type === 'retry') {
        expect(action.delayMs).toBeGreaterThan(0);
      }
    });

    it('rate_limit 重试耗尽应 abort', () => {
      recovery.noteRetryAttempt();
      recovery.noteRetryAttempt();
      recovery.noteRetryAttempt();
      const action = recovery.decide(makeErr('rate limit', 429));
      expect(action.type).toBe('abort');
    });

    it('overloaded 连续 3 次应切换模型', () => {
      // 前两次返回 retry
      recovery.decide(makeErr('overloaded', 529));
      recovery.decide(makeErr('overloaded', 529));
      // 第三次切换模型
      const action = recovery.decide(makeErr('overloaded', 529));
      expect(action.type).toBe('switch_model');
      if (action.type === 'switch_model') {
        expect(action.fallbackModel.id).toBe('fallback');
      }
    });

    it('overloaded 无备选模型时应 retry 然后 abort', () => {
      const r = new ErrorRecovery({ primaryModel: PRIMARY }); // 无 fallback
      r.noteRetryAttempt();
      r.noteRetryAttempt();
      r.noteRetryAttempt();
      const action = r.decide(makeErr('overloaded', 529));
      expect(action.type).toBe('abort');
    });

    it('prompt_too_long 应返回 reactive_compact', () => {
      const action = recovery.decide(makeErr('context_length_exceeded'));
      expect(action.type).toBe('reactive_compact');
    });

    it('prompt_too_long 已尝试 compact 后应 abort', () => {
      recovery.markReactiveCompactAttempted();
      const action = recovery.decide(makeErr('context_length_exceeded'));
      expect(action.type).toBe('abort');
    });

    it('auth_error 应立即 abort', () => {
      const action = recovery.decide(makeErr('invalid api key', 401));
      expect(action.type).toBe('abort');
    });

    it('network_error 应返回 retry', () => {
      const action = recovery.decide(makeErr('ECONNREFUSED'));
      expect(action.type).toBe('retry');
    });

    it('server_error 应返回 retry', () => {
      const action = recovery.decide(makeErr('internal server error', 500));
      expect(action.type).toBe('retry');
    });

    it('真实 5xx 应走 server_error 并重试 3 次后 abort', () => {
      const error = new ProviderHttpError('openai-responses', 500, 'internal server error', '{"error":"boom"}');
      expect(recovery.decide(error).type).toBe('retry');
      recovery.noteRetryAttempt();
      expect(recovery.decide(error).type).toBe('retry');
      recovery.noteRetryAttempt();
      expect(recovery.decide(error).type).toBe('retry');
      recovery.noteRetryAttempt();
      expect(recovery.decide(error)).toEqual({
        type: 'abort',
        reason: 'server_error retries exhausted',
      });
    });

    it('empty_stream 只重试一次然后 abort', () => {
      const error = new ProviderEmptyStreamError('openai-responses');
      expect(recovery.decide(error).type).toBe('retry');
      recovery.noteRetryAttempt();
      expect(recovery.decide(error)).toEqual({
        type: 'abort',
        reason: 'empty_stream retries exhausted',
      });
    });

    it('401 应立即 abort 且不进入 server_error 重试', () => {
      const error = new ProviderHttpError('openai-responses', 401, 'unauthorized');
      expect(recovery.decide(error)).toEqual({
        type: 'abort',
        reason: 'authentication failed; check API key',
      });
    });

    it('abort 错误应保留原始 cause 与 HTTP 字段', () => {
      const original = new ProviderHttpError('openai-responses', 500, 'upstream exploded', '{"error":"boom"}');
      recovery.noteRetryAttempt();
      recovery.noteRetryAttempt();
      recovery.noteRetryAttempt();
      const action = recovery.decide(original);
      expect(action.type).toBe('abort');
      if (action.type !== 'abort') {
        throw new Error('expected abort');
      }
      const abortError = recovery.createAbortError(original, action.reason);
      expect(abortError).toBeInstanceOf(AgentRecoveryAbortError);
      expect(abortError.cause).toBe(original);
      expect(abortError.recoveryCategory).toBe('server_error');
      expect(abortError.lastStatus).toBe(500);
      expect(abortError.bodySnippet).toContain('boom');
      expect(abortError.attempts).toBe(4);
      expect(abortError.maxAttempts).toBe(4);
    });

    it('unknown error 应 abort', () => {
      const action = recovery.decide(makeErr('???'));
      expect(action.type).toBe('abort');
    });

    it('ProviderWireFailureError 应分类为 unknown 并立即 abort', () => {
      const original = new ProviderWireFailureError('openai-responses', 'Account suspended by provider', {
        code: 'account_suspended',
        bodyText: '{"code":"account_suspended"}',
      });
      expect(recovery.classifyError(original)).toBe('unknown');
      expect(recovery.decide(original)).toEqual({
        type: 'abort',
        reason: 'unrecoverable error: PROVIDER_WIRE_FAILURE: [openai-responses] Account suspended by provider',
      });
      const abortError = recovery.createAbortError(original, 'unrecoverable error');
      expect(abortError.cause).toBe(original);
      expect(abortError.recoveryCategory).toBe('unknown');
      expect(abortError.bodySnippet).toContain('account_suspended');
    });

    it('AgentRecoveryAbortError 构造时 bodySnippet 应截断至 300 字符', () => {
      const longSnippet = 'x'.repeat(1000);
      const abort = new AgentRecoveryAbortError('[Recovery abort] test', {
        cause: new Error('boom'),
        category: 'unknown',
        attempts: 1,
        maxAttempts: 1,
        bodySnippet: longSnippet,
      });
      expect(abort.bodySnippet).toBeDefined();
      expect(abort.bodySnippet!.length).toBeLessThanOrEqual(300);
    });

    it('stream_protocol 应 abort 且不重试', () => {
      const error = makeErr('Provider emitted delta after closing virtual:reasoning.');
      error.name = 'ProviderStreamProtocolError';
      (error as { code?: string }).code = 'PROVIDER_STREAM_BLOCK_CLOSED';
      const action = recovery.decide(error);
      expect(action).toEqual({
        type: 'abort',
        reason: 'PROVIDER_STREAM_BLOCK_CLOSED: Provider emitted delta after closing virtual:reasoning.',
      });
      recovery.noteRetryAttempt();
      expect(recovery.decide(error).type).toBe('abort');
    });
  });

  describe('getRetryDelay', () => {
    it('应实现指数退避', () => {
      const d0 = recovery.getRetryDelay(0);
      const d1 = recovery.getRetryDelay(1);
      const d2 = recovery.getRetryDelay(2);
      // 基本递增：d1/d0 ≈ 2, d2/d0 ≈ 4（允许 500ms 抖动）
      expect(d0).toBeGreaterThanOrEqual(1000);
      expect(d0).toBeLessThanOrEqual(1500);
      expect(d1).toBeGreaterThanOrEqual(2000);
      expect(d1).toBeLessThanOrEqual(2500);
      expect(d2).toBeGreaterThanOrEqual(4000);
      expect(d2).toBeLessThanOrEqual(4500);
    });

    it('waits at least as long as the provider asked and ends the turn when the request exceeds the window', () => {
      const asked = (retryAfterMs: number) =>
        new ProviderHttpError('openai-responses', 429, 'slow down', undefined, retryAfterMs);
      expect(recovery.decide(asked(9_000))).toEqual({ type: 'retry', delayMs: 9_000 });
      const short = recovery.decide(asked(10));
      expect(short.type).toBe('retry');
      expect((short as { delayMs: number }).delayMs).toBeGreaterThanOrEqual(1000);
      expect(recovery.decide(asked(MAX_RETRY_AFTER_MS + 1))).toMatchObject({ type: 'abort' });
    });

    it('reads Retry-After from seconds, HTTP dates and retry-after-ms headers', () => {
      const headers = (values: Record<string, string>) => ({ get: (name: string) => values[name] ?? null });
      expect(parseRetryAfterMs(headers({ 'retry-after': '3' }))).toBe(3_000);
      expect(parseRetryAfterMs(headers({ 'retry-after-ms': '250' }))).toBe(250);
      expect(parseRetryAfterMs(headers({ 'retry-after': new Date(10_000).toUTCString() }), 4_000)).toBe(6_000);
      expect(parseRetryAfterMs(headers({}))).toBeUndefined();
    });
  });

  describe('状态管理', () => {
    it('reset 应重置恢复状态但保留 currentModel', () => {
      recovery.noteRetryAttempt();
      recovery.markReactiveCompactAttempted();

      recovery.reset();

      const state = recovery.getState();
      expect(state.recoveryCount).toBe(0);
      expect(state.consecutiveOverloads).toBe(0);
      expect(state.hasAttemptedReactiveCompact).toBe(false);
      expect(state.currentModel.id).toBe('primary');
    });

    it('getCurrentModel 应返回当前模型', () => {
      expect(recovery.getCurrentModel().id).toBe('primary');
    });
  });
});
