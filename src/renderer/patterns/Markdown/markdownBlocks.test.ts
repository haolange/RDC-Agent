import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown, { type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { describe, expect, it } from 'vitest';
import { splitMarkdownBlocks } from './markdownBlocks';
import { remarkCallouts } from './remarkCallouts';
import { remarkCodeFenceTitle } from './codeFence';
import { rehypeOpenFence } from './rehypeOpenFence';

const ANSWER = [
  'Setext title',
  '============',
  '',
  '## Findings',
  '',
  'The draw at **EID 412** writes the target.',
  '',
  '- tight one',
  '- tight two',
  '',
  '1. loose step',
  '',
  '   ```hlsl',
  '   float4 main() : SV_Target',
  '',
  '   { return 0; }',
  '   ```',
  '',
  '2. second step',
  '',
  '| Pass | Cost |',
  '| --- | ---: |',
  '| GBuffer | 1.2 ms |',
  '',
  '> [!WARNING]',
  '> The overlay was not inspected.',
  '',
  '> plain quote',
  '',
  '$$',
  'L = \\int f',
  '',
  'g',
  '$$',
  '',
  '```text',
  'first',
  '',
  'after a blank line',
  '```',
  '',
  '---',
  '',
  '    indented code',
  '',
  '    still code',
  '',
  'Closing paragraph.',
  '',
  '```ts',
  'const open = true;',
  '',
  'unfinished',
].join('\n');

const PIPELINES: Record<string, Pick<Options, 'remarkPlugins' | 'rehypePlugins'>> = {
  streaming: { remarkPlugins: [remarkGfm, remarkCallouts, remarkCodeFenceTitle], rehypePlugins: [rehypeOpenFence] },
  full: { remarkPlugins: [remarkGfm, remarkMath, remarkCallouts, remarkCodeFenceTitle], rehypePlugins: [] },
};

const render = (source: string, pipeline: Pick<Options, 'remarkPlugins' | 'rehypePlugins'>) =>
  renderToStaticMarkup(createElement(Markdown, pipeline, source))
    .replace(/>\s+</g, '><')
    .trim();

describe('markdown blocks', () => {
  it.each(Object.keys(PIPELINES))('renders the split %s answer exactly as the whole answer', (name) => {
    const pipeline = PIPELINES[name]!;
    const blocks = splitMarkdownBlocks(ANSWER);
    expect(blocks.length).toBeGreaterThan(10);
    expect(blocks.join('\n')).toBe(ANSWER);
    expect(blocks.map((block) => render(block, pipeline)).join('')).toBe(render(ANSWER, pipeline));
  });

  it('keeps every finished block unchanged while the answer streams', () => {
    const final = splitMarkdownBlocks(ANSWER);
    for (let length = 1; length <= ANSWER.length; length++) {
      const finished = splitMarkdownBlocks(ANSWER.slice(0, length)).slice(0, -1);
      expect(finished).toEqual(final.slice(0, finished.length));
    }
  });

  it('keeps a document whose footnotes or reference definitions resolve across blocks whole', () => {
    expect(splitMarkdownBlocks('See [^1].\n\nMore.\n\n[^1]: Source')).toHaveLength(1);
    expect(splitMarkdownBlocks('See [the spec][spec].\n\nMore.\n\n[spec]: https://example.com')).toHaveLength(1);
  });
});
