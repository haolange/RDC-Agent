import { describe, expect, it } from 'vitest';
import { localizedTranslator } from '../../i18n/messages';
import { contextNodeNote } from './contextNodeLabel';
import type { ContextNode } from '@shared/types/contextComposition';

const imageNode = (image: NonNullable<ContextNode['image']>): ContextNode => ({
  id: 'conversation/t0/image',
  category: 'conversation',
  kind: 'image',
  tokens: 1536,
  image,
});

describe('context node note', () => {
  it("names an image's dimensions before its size, and only its size when they could not be read", () => {
    const t = localizedTranslator('en');
    expect(contextNodeNote(imageNode({ mimeType: 'image/png', bytes: 8501, width: 1536, height: 1024 }), t)).toMatch(
      /^PNG · 1536×1024 · \S/u,
    );
    expect(contextNodeNote(imageNode({ mimeType: 'image/png', bytes: 8501 }), t)).toMatch(/^PNG · \d/u);
  });
});
