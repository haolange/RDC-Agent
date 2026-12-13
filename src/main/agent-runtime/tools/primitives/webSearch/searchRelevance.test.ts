import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { queryTerms, resultsAnswerQuery } from './searchRelevance';
import { parseExaText, parseParallelText } from './searchServiceAdapters';
import type { WebSearchResult } from './searchTypes';

const fixture = (name: string) => readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf8');
const mcpText = (reply: string) =>
  (JSON.parse(reply) as { result: { content: Array<{ text: string }> } }).result.content[0].text;

const SHADER_QUERY = '"GetMobileLocalLightData" OR "ForwardLocalLightDataPacked" "DwordToUNorm"';
const ADRENO_QUERY = 'Adreno Vulkan RelaxedPrecision unpack UNorm4x8 OR half4 bug';

describe('search relevance', () => {
  it('splits a query into lower-case words without operators, and CJK into two-character pieces', () => {
    expect(queryTerms(SHADER_QUERY)).toEqual([
      'getmobilelocallightdata',
      'forwardlocallightdatapacked',
      'dwordtounorm',
    ]);
    expect(queryTerms('头发发白')).toEqual(['头发', '发发', '发白']);
  });

  it('rejects the unrelated pages the real traces returned', () => {
    const dealer: WebSearchResult[] = [
      {
        title: 'New Toyota Dealer in Seattle',
        url: 'https://www.toyotaofseattle.com/',
        snippet: 'Browse new and used Toyota cars, SUVs and trucks.',
      },
    ];
    const usps: WebSearchResult[] = [
      {
        title: 'USPS Tracking',
        url: 'https://www.usps.com/',
        snippet: 'Track packages and mail, schedule a pickup.',
      },
    ];

    expect(resultsAnswerQuery(dealer, queryTerms(SHADER_QUERY))).toBe(false);
    expect(resultsAnswerQuery(usps, queryTerms(ADRENO_QUERY))).toBe(false);
    expect(resultsAnswerQuery(dealer, queryTerms(ADRENO_QUERY))).toBe(false);
  });

  it('accepts the recorded Exa and Parallel answers', () => {
    const sse = fixture('exa-relaxed-precision.sse');
    const exaReply = sse
      .split('\n')
      .find((line) => line.startsWith('data:'))
      ?.slice(5);
    const exa = parseExaText(mcpText(exaReply ?? ''));
    const parallel = parseParallelText(mcpText(fixture('parallel-relaxed-precision.json'))) ?? [];

    expect(exa.length).toBeGreaterThan(0);
    expect(parallel.length).toBeGreaterThan(0);
    expect(resultsAnswerQuery(exa, queryTerms(ADRENO_QUERY))).toBe(true);
    expect(resultsAnswerQuery(parallel, queryTerms(ADRENO_QUERY))).toBe(true);
  });
});
