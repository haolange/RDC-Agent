import type { WebSearchResult } from './searchTypes';

/**
 * The one relevance judgement the program can make: whether any result mentions any word of the query. A response
 * where none does (a page of car dealers for a shader identifier) answers nothing, so the chain moves on. Single
 * results are not filtered: a semantic search engine rightly returns pages that do not repeat every literal word.
 */
const OPERATORS = new Set(['or', 'and', 'not']);
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/u;
const WORDS =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}_]+/gu;

/** Latin words of three or more letters, and every two-character piece of a CJK run. */
export function queryTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const word of query.normalize('NFKC').toLowerCase().match(WORDS) ?? []) {
    if (CJK.test(word)) {
      for (let index = 0; index + 1 < word.length; index += 1) terms.add(word.slice(index, index + 2));
    } else if (word.length >= 3 && !OPERATORS.has(word)) {
      terms.add(word);
    }
  }
  return [...terms];
}

/** True when some result mentions some query term in its title, snippet or URL; a query with no terms passes. */
export function resultsAnswerQuery(results: readonly WebSearchResult[], terms: readonly string[]): boolean {
  if (terms.length === 0) return true;
  return results.some((result) => {
    const text = `${result.title} ${result.snippet} ${result.url}`.normalize('NFKC').toLowerCase();
    return terms.some((term) => text.includes(term));
  });
}
