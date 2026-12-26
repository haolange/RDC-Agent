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
  it('identifies the image by format and available dimensions without displaying storage sizes', () => {
    const t = localizedTranslator('en');
    expect(contextNodeNote(imageNode({ mimeType: 'image/png', bytes: 8501, width: 1536, height: 1024 }), t)).toBe(
      'PNG · 1536×1024',
    );
    expect(contextNodeNote(imageNode({ mimeType: 'image/png', bytes: 8501 }), t)).toBe('PNG');
  });
  it('distinguishes summarized results from verbatim results', () => {
    const result: ContextNode = { id: 'result', kind: 'tool-result', category: 'conversation', tokens: 100 };
    const t = localizedTranslator('en');
    expect(contextNodeNote(result, t)).toBeNull();
    expect(contextNodeNote({ ...result, offloadedBytes: 805 }, t)).toBe('Summary');
  });
});
