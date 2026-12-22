import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, expect, it } from 'vitest';
import { artifactizeToolResult } from '../../agent-runtime/tools/ToolResultArtifactizer';
import { readArtifactPage } from '../../testing/readArtifactPage';
import { SessionArtifactResolver } from './SessionArtifactResolver';
import { resetSessionArtifactQuotaLedger } from './SessionArtifactQuota';
import { assertImageRefsReceipted, missingImageReceipts, toolReceiptImageRefs } from './ToolReceiptImages';

const roots: string[] = [];
afterEach(() => {
  resetSessionArtifactQuotaLedger();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const png = (seed: number) =>
  Buffer.from(
    `89504e470d0a1a0a0000000d4948445200000001000000010806000000${seed.toString(16).padStart(2, '0')}15c489`,
    'hex',
  );

function regionRead() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-receipt-images-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'one'));
  const resolver = new SessionArtifactResolver({
    resolveSessionPath: (id) => (id === 'one' ? path.join(root, id) : null),
  });
  const result = artifactizeToolResult({
    sessionId: 'one',
    toolCallId: 'crop',
    toolName: 'read_image',
    resolver,
    pinBelowThreshold: true,
    result: {
      content: [{ type: 'image', mimeType: 'image/png', data: png(1).toString('base64') }],
      evidenceImages: [{ type: 'image', mimeType: 'image/png', data: png(2).toString('base64') }],
    },
  });
  const receipt = (result.details as { evidenceArtifact: { ref: string } }).evidenceArtifact.ref;
  return { resolver, receipt, images: toolReceiptImageRefs(resolver, 'one', receipt).map((image) => image.uri) };
}

it("lists a region read's cropped view and its source, and refuses either image cited without that receipt", () => {
  const { resolver, receipt, images } = regionRead();
  expect(images).toHaveLength(2);
  expect(images.every((uri) => /^session:\/\/tool-outputs\/image-[a-f0-9]{64}\.png$/u.test(uri))).toBe(true);
  expect(() => assertImageRefsReceipted(resolver, 'one', [receipt, ...images])).not.toThrow();
  expect(() => assertImageRefsReceipted(resolver, 'one', [images[1]!])).toThrow(/Cite the read's Evidence ref/u);
  expect(toolReceiptImageRefs(resolver, 'one', images[0]!)).toEqual([]);
});

it('names the receipt that lists an image cited alone, and nothing for a cited receipt or an unlisted image', () => {
  const { resolver, receipt, images } = regionRead();
  expect(missingImageReceipts(resolver, 'one', [images[0]!, images[1]!])).toEqual([
    { uri: receipt, hash: readArtifactPage(resolver, 'one', receipt, { limit: 1 }).hash },
  ]);
  expect(missingImageReceipts(resolver, 'one', [receipt, images[0]!])).toEqual([]);
  const unlisted = `session://tool-outputs/image-${'0'.repeat(64)}.png`;
  expect(missingImageReceipts(resolver, 'one', [unlisted])).toEqual([]);
});
