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
const chunks = (source: string) => splitMarkdownBlocks(source).map((block) => block.source);

describe('markdown blocks', () => {
  it.each(Object.keys(PIPELINES))('renders the split %s answer exactly as the whole answer', (name) => {
    const pipeline = PIPELINES[name]!;
    const blocks = chunks(ANSWER);
    expect(blocks.length).toBeGreaterThan(10);
    expect(blocks.join('\n')).toBe(ANSWER);
    expect(blocks.map((block) => render(block, pipeline)).join('')).toBe(render(ANSWER, pipeline));
  });

  it('keeps every finished block unchanged while the answer streams', () => {
    const final = chunks(ANSWER);
    for (let length = 1; length <= ANSWER.length; length++) {
      const finished = chunks(ANSWER.slice(0, length)).slice(0, -1);
      expect(finished).toEqual(final.slice(0, finished.length));
    }
  });

  it('keeps a document whose footnotes or reference definitions resolve across blocks whole', () => {
    expect(splitMarkdownBlocks('See [^1].\n\nMore.\n\n[^1]: Source')).toHaveLength(1);
    expect(splitMarkdownBlocks('See [the spec][spec].\n\nMore.\n\n[spec]: https://example.com')).toHaveLength(1);
  });

  it('keeps a long loose ordered list in one block without merging a following independent paragraph', () => {
    const looseItems = Array.from({ length: 30 }, (_, index) => `${index + 7}. Item ${index}`).join('\n\n');
    const source = `Before the list.\n\n${looseItems}\n\nAfter the list.`;
    const blocks = chunks(source);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toContain('36. Item 29');
    expect(blocks.join('\n')).toBe(source);
    expect(blocks.map((block) => render(block, PIPELINES.streaming!)).join('')).toBe(
      render(source, PIPELINES.streaming!),
    );
  });

  it('keeps independent prefix blocks while resolving streamed references and numbering footnotes together', () => {
    const prefix = 'Introduction.\n\nAn independent heading.\n\n';
    const usage = 'See [the spec][spec] and note[^first].\n\nAnother note[^second].\n\n';
    const definitions = '[spec]: https://example.com\n\n[^first]: First note.\n\n[^second]: Second note.';
    const source = prefix + usage + definitions;
    const blocks = chunks(source);
    expect(blocks).toHaveLength(3);
    expect(blocks.slice(0, 2)).toEqual(chunks(prefix + usage).slice(0, 2));
    expect(blocks.map((block) => render(block, PIPELINES.streaming!)).join('')).toBe(
      render(source, PIPELINES.streaming!),
    );
  });

  it('keeps the finished boundary inside a reference-bearing tail', () => {
    const complete = 'See note[^1].\n\nA finished paragraph.\n\n';
    const tail = 'A paragraph still streaming';
    expect(splitMarkdownBlocks(complete + tail)).toEqual([
      { source: complete + tail, completeThrough: complete.length },
    ]);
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
