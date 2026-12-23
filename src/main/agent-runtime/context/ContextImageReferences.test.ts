import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, expect, it, vi } from 'vitest';
import { resetSessionArtifactQuotaLedger } from '../../sessions/artifacts/SessionArtifactQuota';
import { sessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';
import { artifactizeToolResult } from '../tools/ToolResultArtifactizer';
import { readArtifactPage } from '../../testing/readArtifactPage';
import { externalizeContextImages, imageReferenceText } from './ContextImageReferences';
import type { Message } from '../core/types';

const sessions = vi.hoisted(() => new Map<string, string>());
vi.mock('../../sessions/artifacts/SessionArtifactResolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../sessions/artifacts/SessionArtifactResolver')>();
  return {
    ...actual,
    sessionArtifactResolver: new actual.SessionArtifactResolver({
      resolveSessionPath: (id) => sessions.get(id) ?? null,
    }),
  };
});

afterEach(() => {
  resetSessionArtifactQuotaLedger();
  for (const dir of sessions.values()) fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  sessions.clear();
});

const png = (seed: number) =>
  Buffer.from(
    `89504e470d0a1a0a0000000d4948445200000001000000010806000000${seed.toString(16).padStart(2, '0')}15c489`,
    'hex',
  );
const sha = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

it("turns an ended turn's images into stored references, naming a receipted tool image by its own file", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-context-images-'));
  sessions.set('one', path.join(root, 'one'));
  fs.mkdirSync(path.join(root, 'one'));
  const toolPixels = png(1);
  const attachment = png(2);
  artifactizeToolResult({
    sessionId: 'one',
    toolCallId: 'call-1',
    toolName: 'read_image',
    pinBelowThreshold: true,
    result: { content: [{ type: 'image', mimeType: 'image/png', data: toolPixels.toString('base64') }] },
  });
  const messages: Message[] = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Compare these' },
        { type: 'image', mimeType: 'image/png', data: attachment.toString('base64') },
        { type: 'image', mimeType: 'image/png', data: '' },
      ],
      timestamp: 1,
    },
    {
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'read_image',
      content: [{ type: 'image', mimeType: 'image/png', data: toolPixels.toString('base64') }],
      isError: false,
      timestamp: 2,
    },
  ];

  const journal = externalizeContextImages('one', messages);
  const files = fs.readdirSync(path.join(root, 'one'), { recursive: true }).length;

  const serialized = JSON.stringify(journal);
  expect(serialized).not.toContain(attachment.toString('base64'));
  expect(serialized).not.toContain(toolPixels.toString('base64'));
  const mediaUri = `session://tool-outputs/media-${sha(attachment)}.png`;
  expect(journal[0]?.content).toEqual([
    { type: 'text', text: 'Compare these' },
    { type: 'text', text: imageReferenceText(mediaUri, sha(attachment)) },
    { type: 'image', mimeType: 'image/png', data: '' },
  ]);
  expect(journal[1]?.content).toEqual([
    {
      type: 'text',
      text: imageReferenceText(`session://tool-outputs/image-${sha(toolPixels)}.png`, sha(toolPixels)),
    },
  ]);
  expect(readArtifactPage(sessionArtifactResolver, 'one', mediaUri, { expectedHash: sha(attachment) }).bytes).toBe(
    attachment.length,
  );
  expect(externalizeContextImages('one', messages)).toEqual(journal);
  expect(fs.readdirSync(path.join(root, 'one'), { recursive: true })).toHaveLength(files);
});
