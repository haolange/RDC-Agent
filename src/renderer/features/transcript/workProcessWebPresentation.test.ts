import { describe, expect, it } from 'vitest';
import { extractWebToolPresentation } from './workProcessWebPresentation';

describe('web search excerpts', () => {
  it('show the page text without the markdown the search service passed through', () => {
    const presentation = extractWebToolPresentation(
      'web_search',
      {
        details: {
          query: 'shadow acne',
          results: [
            {
              url: 'https://docs.example.org/shadows',
              title: 'Shadows',
              snippet:
                '### Shadow acne Symptom: **striped** patterns. ```c // VK_VERSION_1_0 ``` See [the spec](https://x.y/z) > quoted',
            },
          ],
        },
      },
      undefined,
      'complete',
    );
    expect(presentation.webPages?.[0]?.snippet).toBe(
      'Shadow acne Symptom: striped patterns. // VK_VERSION_1_0 See the spec quoted',
    );
  });
});
