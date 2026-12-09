import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { normalizeWebUrl } from '@shared/utils/webUrl';
import { MessageMarkdown } from './MessageMarkdown';
import { loadMarkdownEnhancers } from './markdownEnhancers';
import { MarkdownSourceProvider, citedSources } from './markdownSources';
import { isFenceClosed } from './rehypeOpenFence';
import { markdownMediaRoute } from './useMarkdownMedia';

vi.mock('./markdownHighlight', () => ({ MARKDOWN_LANGUAGES: {}, MARKDOWN_LANGUAGE_ALIASES: {} }));
vi.mock('../investigation/ChatSurface', () => ({ ChatSurface: () => createElement('output', null, 'Ready surface') }));
vi.mock('katex/dist/katex.min.css', () => ({}));

const read = {
  url: 'https://renderdoc.org/docs/',
  domain: 'renderdoc.org',
  title: 'RenderDoc Docs',
  summary: 'Getting started.',
};

const render = (content: string, deferHeavyPlugins = false) =>
  renderToStaticMarkup(
    createElement(MarkdownSourceProvider, {
      sources: [read],
      children: createElement(MessageMarkdown, { content, deferHeavyPlugins }),
    }),
  );

describe('rich answer Markdown', () => {
  it('cites a page the turn read as a pill and leaves other links as plain external links', () => {
    const html = render('见 [文档](https://www.renderdoc.org/docs) 与 [别处](https://example.com/a)。');
    expect(html).toMatch(
      /<a class="markdown-citation" href="https:\/\/renderdoc.org\/docs\/"[^>]*data-tooltip="RenderDoc Docs\nGetting started."/,
    );
    expect(html).toContain('<span class="ui-overflow-fade markdown-citation-label">renderdoc.org</span>');
    expect(html).toMatch(
      /<a href="https:\/\/example.com\/a" target="_blank" rel="noreferrer noopener" data-tooltip="example.com">别处<\/a>/,
    );
  });

  it('keeps footnote references in the page', () => {
    const html = render('正文[^1]\n\n[^1]: 注释');
    const reference = /<a[^>]*data-footnote-ref[^>]*>/.exec(html)?.[0] ?? '';
    expect(reference).toContain('href="#user-content-fn-1"');
    expect(reference).not.toContain('target=');
    expect(html).toContain('class="sr-only"');
  });

  it('publishes a complete surface in a reference-bearing block and retains it when streaming ends', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    const root = createRoot(host);
    const link = `session://surfaces/${'a'.repeat(16)}.json#sha256:${'a'.repeat(64)}`;
    const prefix = `See [the spec][spec] and note[^1].\n\n[Interface](${link})`;
    const complete = `${prefix}\n\nA final paragraph.\n\n[spec]: https://example.com\n\n[^1]: Notes`;
    const update = (content: string, deferHeavyPlugins: boolean) =>
      act(async () =>
        root.render(
          createElement(MarkdownSourceProvider, {
            sources: [],
            sessionId: 'session-a',
            children: createElement(MessageMarkdown, { content, deferHeavyPlugins }),
          }),
        ),
      );
    try {
      await loadMarkdownEnhancers();
      await update(prefix, true);
      expect(host.querySelector('output')).toBeNull();
      await update(complete, true);
      const surface = host.querySelector('output');
      const footnote = host.querySelector('a[data-footnote-ref]');
      expect(surface?.textContent).toBe('Ready surface');
      expect(footnote?.getAttribute('href')).toBe('#user-content-fn-1');
      expect(host.querySelector('a[href="https://example.com"]')?.textContent).toBe('the spec');
      await update(complete, false);
      expect(host.querySelector('output')).toBe(surface);
      expect(host.querySelector('a[data-footnote-ref]')).toBe(footnote);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('renders > [!WARNING] as a callout without the marker', () => {
    const html = render('> [!WARNING]\n> 先备份 capture。');
    expect(html).toContain('class="markdown-callout is-warning"');
    expect(html).toContain('先备份 capture。');
    expect(html).not.toContain('[!WARNING]');
  });

  it('names the file a fence declares and folds blocks past thirty lines', () => {
    const titled = render('```ts:src/app.ts\nconst a = 1;\n```');
    expect(titled).toContain('<span class="ui-overflow-fade markdown-code-block-file">src/app.ts</span>');
    expect(titled).toContain('<span class="markdown-code-block-lang">ts</span>');
    const long = render(`\`\`\`text\n${Array.from({ length: 40 }, (_, line) => `line ${line}`).join('\n')}\n\`\`\``);
    expect(long).toContain('markdown-code-block is-folded');
    expect(long).toContain('aria-expanded="false"');
  });

  it('keeps the language of a block whose fence is still streaming', () => {
    const html = render('```hlsl\nfloat4 main() : SV_Target', true);
    expect(html).toContain('<span class="markdown-code-block-lang">hlsl</span>');
  });
});

describe('answer helpers', () => {
  it('tells closed fences from open ones', () => {
    expect(isFenceClosed('```ts\nconst a = 1;\n```')).toBe(true);
    expect(isFenceClosed('```ts\nconst a')).toBe(false);
    expect(isFenceClosed('~~~\na\n```')).toBe(false);
    expect(isFenceClosed('    indented code')).toBe(true);
  });

  it('lists cited reads once, in citation order', () => {
    const sources = new Map([[normalizeWebUrl(read.url), read]]);
    expect(
      citedSources('[a](https://renderdoc.org/docs) [b](https://renderdoc.org/docs/#x) [c](https://x.dev)', sources),
    ).toEqual([read]);
  });

  it('routes media references to one controlled channel or none', () => {
    expect(markdownMediaRoute('https://cdn.example.com/a.png')).toBe('remote');
    expect(markdownMediaRoute('http://cdn.example.com/a.png')).toBeNull();
    expect(markdownMediaRoute('javascript:alert(1)')).toBeNull();
    expect(markdownMediaRoute('session://tool-outputs/shot.png')).toBe('local');
    expect(markdownMediaRoute('docs/frame.png')).toBe('local');
  });
});
