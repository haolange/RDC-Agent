import { describe, expect, it } from 'vitest';
import {
  cacheHitRatePercent,
  finalizeProviderUsage,
  normalizeCacheUsage,
  splitAnthropicCacheWrite,
} from './normalizeCacheUsage';

describe('normalizeCacheUsage', () => {
  it('prefers native prompt_cache hit/miss over cacheRead', () => {
    expect(
      normalizeCacheUsage({
        inputTokens: 100,
        promptCacheHitTokens: 80,
        promptCacheMissTokens: 20,
        cacheReadTokens: 50,
      }),
    ).toEqual({ cacheHitTokens: 80, cacheMissTokens: 20 });
  });

  it('fills missing native side with zero when the other is present', () => {
    expect(
      normalizeCacheUsage({
        inputTokens: 100,
        promptCacheHitTokens: 40,
      }),
    ).toEqual({ cacheHitTokens: 40, cacheMissTokens: 0 });

    expect(
      normalizeCacheUsage({
        inputTokens: 100,
        promptCacheMissTokens: 15,
      }),
    ).toEqual({ cacheHitTokens: 0, cacheMissTokens: 15 });
  });

  it('falls through to cacheRead when native sides are both zero', () => {
    expect(
      normalizeCacheUsage({
        inputTokens: 100,
        promptCacheHitTokens: 0,
        promptCacheMissTokens: 0,
        cacheReadTokens: 30,
      }),
    ).toEqual({ cacheHitTokens: 30, cacheMissTokens: 70 });
  });

  it('falls back to cacheRead with miss = max(input - hit, 0)', () => {
    expect(
      normalizeCacheUsage({
        inputTokens: 100,
        cacheReadTokens: 70,
      }),
    ).toEqual({ cacheHitTokens: 70, cacheMissTokens: 30 });
  });

  it('clamps miss at zero when cacheRead exceeds input', () => {
    expect(
      normalizeCacheUsage({
        inputTokens: 50,
        cacheReadTokens: 80,
      }),
    ).toEqual({ cacheHitTokens: 80, cacheMissTokens: 0 });
  });

  it('fail-closes when neither native nor cacheRead is present', () => {
    expect(normalizeCacheUsage({ inputTokens: 100 })).toEqual({});
    expect(
      normalizeCacheUsage({
        inputTokens: 100,
        // cacheWrite alone must not invent hit/miss
      }),
    ).toEqual({});
  });

  it('ignores negative or non-finite wire values', () => {
    expect(
      normalizeCacheUsage({
        inputTokens: 100,
        promptCacheHitTokens: -1,
        cacheReadTokens: 40,
      }),
    ).toEqual({ cacheHitTokens: 40, cacheMissTokens: 60 });
  });
});

describe('finalizeProviderUsage', () => {
  it('attaches normalized hit/miss while preserving wire cacheRead/write', () => {
    expect(
      finalizeProviderUsage({
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 60,
        cacheWriteTokens: 5,
        reasoningTokens: 3,
      }),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
      cacheReadTokens: 60,
      cacheWriteTokens: 5,
      reasoningTokens: 3,
      cacheHitTokens: 60,
      cacheMissTokens: 40,
    });
  });

  it('maps DeepSeek native fields without requiring cacheRead', () => {
    expect(
      finalizeProviderUsage({
        inputTokens: 90,
        outputTokens: 5,
        promptCacheHitTokens: 70,
        promptCacheMissTokens: 20,
      }),
    ).toMatchObject({
      cacheHitTokens: 70,
      cacheMissTokens: 20,
    });
  });

  it('propagates cacheWriteLongTokens when present', () => {
    const usage = finalizeProviderUsage({
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 700,
      cacheWriteTokens: 300,
      cacheWriteLongTokens: 150,
    });
    expect(usage.cacheWriteLongTokens).toBe(150);
    expect(usage.cacheWriteTokens).toBe(300);
    expect(usage.cacheReadTokens).toBe(700);
    expect(usage.cacheHitTokens).toBe(700);
    expect(usage.cacheMissTokens).toBe(300);
  });

  it('omits cacheWriteLongTokens when absent', () => {
    const usage = finalizeProviderUsage({
      inputTokens: 500,
      outputTokens: 100,
      cacheWriteTokens: 50,
    });
    expect(usage.cacheWriteLongTokens).toBeUndefined();
    expect(usage.cacheWriteTokens).toBe(50);
  });
});

describe('splitAnthropicCacheWrite', () => {
  it('returns only cacheWriteTokens when no long-lived write', () => {
    const result = splitAnthropicCacheWrite(500, undefined);
    expect(result).toEqual({ cacheWriteTokens: 500 });
  });

  it('returns only cacheWriteTokens when long-lived write is zero', () => {
    const result = splitAnthropicCacheWrite(500, 0);
    expect(result).toEqual({ cacheWriteTokens: 500 });
  });

  it('splits long-lived portion from total cache write', () => {
    const result = splitAnthropicCacheWrite(500, 200);
    expect(result).toEqual({ cacheWriteTokens: 500, cacheWriteLongTokens: 200 });
  });

  it('clamps long-lived write to total when it exceeds', () => {
    const result = splitAnthropicCacheWrite(300, 999);
    expect(result).toEqual({ cacheWriteTokens: 300, cacheWriteLongTokens: 300 });
  });
});

describe('cacheHitRatePercent', () => {
  it('returns rounded percent and omits zero denominator', () => {
    expect(cacheHitRatePercent(80, 20)).toBe(80);
    expect(cacheHitRatePercent(1, 2)).toBe(33);
    expect(cacheHitRatePercent(100, 0)).toBe(100);
    expect(cacheHitRatePercent(0, 100)).toBe(0);
    expect(cacheHitRatePercent(0, 0)).toBeUndefined();
  });
});
