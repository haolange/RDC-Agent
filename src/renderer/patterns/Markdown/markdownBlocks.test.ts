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

  it('splits footnote documents and long loose lists while streaming without losing finished-block stability', () => {
    expect(splitMarkdownBlocks('See [^1].\n\nMore.\n\n[^1]: Source', { streaming: true }).length).toBeGreaterThan(1);

    const looseItems = Array.from({ length: 30 }, (_, index) => `- item ${index}`).join('\n\n');
    const finalChunks = splitMarkdownBlocks(looseItems, { streaming: true });
    expect(finalChunks.length).toBeGreaterThan(1);
    expect(finalChunks.join('\n')).toBe(looseItems);

    for (let cut = 10; cut < looseItems.length; cut += 7) {
      const finished = splitMarkdownBlocks(looseItems.slice(0, cut), { streaming: true }).slice(0, -1);
      expect(finished).toEqual(finalChunks.slice(0, finished.length));
    }
  });

  it('disables multi-language highlight auto-detection in both streaming and full enhancers', async () => {
    const { loadMarkdownEnhancers, useMarkdownEnhancers } = await import('./markdownEnhancers');
    await loadMarkdownEnhancers();
    let captured: ReturnType<typeof useMarkdownEnhancers> = null;
    function Capture() {
      captured = useMarkdownEnhancers();
      return null;
    }
    renderToStaticMarkup(createElement(Capture));
    expect(captured).not.toBeNull();
    const streamingHighlight = captured!.streamingRehypePlugins.find((entry) => Array.isArray(entry)) as
      [unknown, { detect?: boolean }] | undefined;
    const fullHighlight = captured!.fullRehypePlugins.find((entry) => Array.isArray(entry)) as
      [unknown, { detect?: boolean }] | undefined;
    expect(streamingHighlight?.[1].detect).toBe(false);
    expect(fullHighlight?.[1].detect).toBe(false);
  });
});
