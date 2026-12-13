import { describe, expect, it } from 'vitest';
import { decodeBingUrl, extractPublishedDate, parseBingResults, parseDuckDuckGoResults } from './htmlSearchParsers';

const BING_REDIRECT =
  'https://www.bing.com/ck/a?!&&p=6ed5490157d895a1887b8c2203c7a5edfc68be83a2f4ea11207f5508cf713c4dJmltdHM9MTc5NzAzMzYwMA&ptn=3&ver=2&hsh=4&fclid=1af61dd9-34d2-6aed-0eac-05f435056b02&u=a1aHR0cHM6Ly93d3cudG95b3Rhb2ZzZWF0dGxlLmNvbS8&ntb=1';

describe('search page parsers', () => {
  it('parses DuckDuckGo HTML results', () => {
    const results = parseDuckDuckGoResults(`
      <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Frenderdoc.org%2F&amp;rut=abc">RenderDoc</a>
      <a class="result__snippet">Jun 30, 2026 - A stand-alone graphics debugger.</a>
    `);

    expect(results).toEqual([
      {
        title: 'RenderDoc',
        url: 'https://renderdoc.org/',
        snippet: 'Jun 30, 2026 - A stand-alone graphics debugger.',
        source: 'renderdoc.org',
        publishedAt: '2026-06-30',
      },
    ]);
  });

  it('parses Bing HTML results', () => {
    const results = parseBingResults(`
      <li class="b_algo"><h2><a href="https://renderdoc.org/">RenderDoc</a></h2><span class="news_dt">Jun 30, 2026</span><div><p>Graphics debugger.</p></div></li>
    `);

    expect(results).toEqual([
      {
        title: 'RenderDoc',
        url: 'https://renderdoc.org/',
        snippet: 'Graphics debugger.',
        source: 'renderdoc.org',
        publishedAt: '2026-06-30',
      },
    ]);
  });

  it('does not invent dates when result text has no date', () => {
    const [result] = parseDuckDuckGoResults(`
      <a rel="nofollow" class="result__a" href="https://example.com/news">Example News</a>
      <a class="result__snippet">A source without a visible publication date.</a>
    `);

    expect(result).toMatchObject({
      title: 'Example News',
      url: 'https://example.com/news',
      source: 'example.com',
      snippet: 'A source without a visible publication date.',
    });
    expect(result).not.toHaveProperty('publishedAt');
    expect(extractPublishedDate('Published recently')).toBeUndefined();
  });

  it('decodes a Bing redirect link to the site it points at and leaves other links alone', () => {
    expect(decodeBingUrl(BING_REDIRECT)).toBe('https://www.toyotaofseattle.com/');
    expect(decodeBingUrl('https://renderdoc.org/docs')).toBe('https://renderdoc.org/docs');

    const [result] = parseBingResults(
      `<li class="b_algo"><h2><a href="${BING_REDIRECT.replaceAll('&', '&amp;')}">Toyota of Seattle</a></h2><p>Dealer.</p></li>`,
    );
    expect(result).toMatchObject({ url: 'https://www.toyotaofseattle.com/', source: 'toyotaofseattle.com' });
  });
});
