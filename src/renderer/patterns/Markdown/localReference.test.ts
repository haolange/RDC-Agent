import { expect, it } from 'vitest';
import { localReference, referenceFromDocument } from './localReference';

it('sorts local links by what the app can open, leaving web links and anchors alone', () => {
  expect(localReference('docs/report.md#claims')).toEqual({ path: 'docs/report.md', kind: 'document' });
  expect(localReference('D:\\Work\\Hair\\notes.TXT')).toEqual({ path: 'D:\\Work\\Hair\\notes.TXT', kind: 'document' });
  expect(localReference('captures/before.png')).toEqual({ path: 'captures/before.png', kind: 'image' });
  expect(localReference('captures/frame.rdc')).toEqual({ path: 'captures/frame.rdc', kind: 'other' });
  expect(localReference('https://example.com/a.md')).toBeNull();
  expect(localReference('#section')).toBeNull();
});

it("resolves a document's relative references from its own folder, keeping an escape for main to refuse", () => {
  expect(referenceFromDocument('../images/before.png', 'docs/reports/hair 报告.md')).toBe('docs/images/before.png');
  expect(referenceFromDocument('./next.md', 'docs/reports/a.md')).toBe('docs/reports/next.md');
  expect(referenceFromDocument('../../../secret.md', 'docs/a.md')).toBe('../../secret.md');
  expect(referenceFromDocument('docs/a.md', null)).toBe('docs/a.md');
  expect(referenceFromDocument('session://outputs/x.png', 'docs/a.md')).toBe('session://outputs/x.png');
});
