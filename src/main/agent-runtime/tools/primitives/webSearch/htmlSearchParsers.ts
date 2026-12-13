import type { WebSearchResult } from './searchTypes';

/**
 * Parsers of the two keyless result pages the web page service reads: DuckDuckGo's HTML endpoint and Bing. Both wrap
 * result links in a redirect; the target URL is decoded so a result names the site it points to.
 */
export const WEB_PAGE_RESULT_LIMIT = 6;

export function parseDuckDuckGoResults(html: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const anchorPattern = /<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorPattern.exec(html)) && results.length < WEB_PAGE_RESULT_LIMIT) {
    const [whole, href = '', inner = ''] = match;
    const url = decodeDuckDuckGoUrl(decodeHtml(href));
    const title = cleanHtmlText(inner);
    if (!url || !title) continue;
    const nearby = html.slice(match.index + whole.length, match.index + whole.length + 1600);
    const snippet = cleanHtmlText(
      nearby.match(/<a\b[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i)?.[1] ??
        nearby.match(/<div\b[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ??
        '',
    );
    const source = getSourceDomain(url);
    const publishedAt = extractPublishedDate(`${title} ${snippet} ${cleanHtmlText(nearby)}`);
    results.push({ title, url, snippet, source, ...(publishedAt ? { publishedAt } : {}) });
  }
  return dedupeResults(results);
}

export function parseBingResults(html: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const blockPattern = /<li\b[^>]*class="[^"]*b_algo[^"]*"[^>]*>([\s\S]*?)<\/li>/gi;
  let match: RegExpExecArray | null;
  while ((match = blockPattern.exec(html)) && results.length < WEB_PAGE_RESULT_LIMIT) {
    const block = match[1] ?? '';
    const anchor = block.match(/<h2[^>]*>\s*<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/h2>/i);
    if (!anchor) continue;
    const [, href = '', inner = ''] = anchor;
    const url = decodeBingUrl(decodeHtml(href));
    const title = cleanHtmlText(inner);
    const snippet = cleanHtmlText(block.match(/<p[^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? '');
    const source = getSourceDomain(url);
    const publishedAt = extractPublishedDate(cleanHtmlText(block));
    if (url && title) results.push({ title, url, snippet, source, ...(publishedAt ? { publishedAt } : {}) });
  }
  return dedupeResults(results);
}

const MONTHS: Record<string, string> = {
  jan: '01',
  january: '01',
  feb: '02',
  february: '02',
  mar: '03',
  march: '03',
  apr: '04',
  april: '04',
  may: '05',
  jun: '06',
  june: '06',
  jul: '07',
  july: '07',
  aug: '08',
  august: '08',
  sep: '09',
  sept: '09',
  september: '09',
  oct: '10',
  october: '10',
  nov: '11',
  november: '11',
  dec: '12',
  december: '12',
};

export function getSourceDomain(rawUrl: string): string | undefined {
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    return hostname.replace(/^www\./, '') || undefined;
  } catch {
    return undefined;
  }
}

export function extractPublishedDate(text: string): string | undefined {
  const source = text.replace(/\s+/g, ' ');
  const iso = source.match(/\b((?:19|20)\d{2})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])\b/);
  if (iso) return formatDateParts(iso[1] ?? '', iso[2] ?? '', iso[3] ?? '');

  const monthDayYear = source.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(0?[1-9]|[12]\d|3[01]),?\s+((?:19|20)\d{2})\b/i,
  );
  if (monthDayYear) {
    const [, name = '', day = '', year = ''] = monthDayYear;
    const month = MONTHS[name.replace('.', '').toLowerCase()];
    if (month) return formatDateParts(year, month, day);
  }

  const dayMonthYear = source.match(
    /\b(0?[1-9]|[12]\d|3[01])\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+((?:19|20)\d{2})\b/i,
  );
  if (dayMonthYear) {
    const [, day = '', name = '', year = ''] = dayMonthYear;
    const month = MONTHS[name.replace('.', '').toLowerCase()];
    if (month) return formatDateParts(year, month, day);
  }

  return undefined;
}

function formatDateParts(year: string, month: string, day: string): string | undefined {
  const numericYear = Number(year);
  const numericMonth = Number(month);
  const numericDay = Number(day);
  if (!Number.isInteger(numericYear) || !Number.isInteger(numericMonth) || !Number.isInteger(numericDay))
    return undefined;
  if (numericMonth < 1 || numericMonth > 12 || numericDay < 1 || numericDay > 31) return undefined;
  return `${String(numericYear).padStart(4, '0')}-${String(numericMonth).padStart(2, '0')}-${String(numericDay).padStart(2, '0')}`;
}
/** Bing wraps a result as `bing.com/ck/a?...&u=a1<base64url of the target>`; anything else is returned as is. */
export function decodeBingUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const wrapped = parsed.searchParams.get('u');
    if (!parsed.hostname.endsWith('bing.com') || !wrapped?.startsWith('a1')) return rawUrl;
    const target = Buffer.from(wrapped.slice(2), 'base64url').toString('utf8');
    return /^https?:\/\//u.test(target) ? target : rawUrl;
  } catch {
    return rawUrl;
  }
}

function decodeDuckDuckGoUrl(rawUrl: string): string {
  const withProtocol = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
  try {
    const parsed = new URL(withProtocol);
    const uddg = parsed.searchParams.get('uddg');
    return uddg ? decodeURIComponent(uddg) : parsed.toString();
  } catch {
    return rawUrl;
  }
}

function dedupeResults(results: WebSearchResult[]): WebSearchResult[] {
  const seen = new Set<string>();
  return results.filter((result) => {
    const key = result.url.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function cleanHtmlText(value: string): string {
  return decodeHtml(value.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeHtml(value: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
  };
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (_match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith('#x')) {
      const codePoint = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : _match;
    }
    if (lower.startsWith('#')) {
      const codePoint = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : _match;
    }
    return named[lower] ?? _match;
  });
}
