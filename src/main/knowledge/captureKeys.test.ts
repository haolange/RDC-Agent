import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../runtime/contentHash';
import { captureKeysOf } from './captureKeys';
import { parseKnowledgeFrontmatter, serializeKnowledgeCard } from './knowledgeCardSchema';
import { KnowledgeIndexService } from './KnowledgeIndexService';
import { KnowledgeQueryService } from './KnowledgeQueryService';
import { toKnowledgeQueryRequest } from './KnowledgeToolQuery';
import { writeKnowledgeCardAtomic } from './knowledgeFs';
import type { SessionArtifactLoad } from '../sessions/artifacts/SessionArtifactResolver';
import type { KnowledgeCardRecord, KnowledgeSpace } from '@shared/types/knowledge';

const L0 = 'a'.repeat(64);
const L1 = 'b'.repeat(64);
const owned: string[] = [];
afterEach(() => owned.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));

function loaded(value: unknown): SessionArtifactLoad {
  const bytes = Buffer.from(JSON.stringify(value));
  return { bytes, hash: sha256Hex(bytes), fileHash: sha256Hex(bytes) } as unknown as SessionArtifactLoad;
}

const gpuResult = (data: unknown) =>
  loaded({
    source: { toolName: 'gpu', toolCallId: 'call' },
    content: [{ type: 'text', text: JSON.stringify({ result: { result_kind: 'x', data } }) }],
  });

const card = (name: string, extra: Partial<KnowledgeCardRecord> = {}): KnowledgeCardRecord => ({
  cardId: `user:cases/${name}.md`,
  spaceId: 'user',
  relativePath: `cases/${name}.md`,
  type: 'fact',
  lifecycle: 'verified',
  title: name,
  scope: {},
  relations: [],
  body: '## Finding\nText.',
  ...extra,
});

describe('knowledge capture keys', () => {
  it('reads shader hashes and marker names from cited GPU results, directly and through a cited record', async () => {
    const fingerprint = gpuResult({ shaders: { pixel: { l0: L0, l1: L1, l2: 'c'.repeat(64) } } });
    const event = gpuResult({ action: { marker_path: ['Frame', 'GBufferPass'] } });
    const record = loaded({
      evidence: [{ artifactRefs: [{ uri: 'session://event', expectedHash: `sha256:${event.fileHash}` }] }],
    });
    const stale = loaded({ artifactRefs: [{ uri: 'session://event', expectedHash: 'f'.repeat(64) }] });
    const claim = loaded({ claimId: 'c', evidenceIds: ['e1'] });
    const artifacts = { load: async () => event };
    const evidence = () => [
      { evidenceId: 'e1', artifactRefs: [{ uri: 'session://event', expectedHash: event.fileHash }] },
    ];

    expect(await captureKeysOf(artifacts, 's', [fingerprint, record], evidence)).toEqual({
      shaderFingerprints: [L0, L1],
      passNames: ['Frame', 'GBufferPass'],
    });
    expect(await captureKeysOf(artifacts, 's', [stale, loaded({ note: 'text' })], evidence)).toEqual({
      shaderFingerprints: [],
      passNames: [],
    });
    expect((await captureKeysOf(artifacts, 's', [claim], evidence)).passNames).toEqual(['Frame', 'GBufferPass']);
  });

  it('finds an earlier card again by the same shader or pass in the Structural lane', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'gpu-capture-keys-'));
    owned.push(root);
    const space: KnowledgeSpace = { spaceId: 'user', kind: 'user', label: 'User', rootPath: root };
    const cards = [card('shader', { shaderFingerprints: [L1], passNames: ['GBufferPass'] }), card('other')];
    for (const record of cards) {
      await writeKnowledgeCardAtomic(path.join(root, record.relativePath), serializeKnowledgeCard(record));
    }
    expect(
      parseKnowledgeFrontmatter(serializeKnowledgeCard(cards[0]!), {
        spaceId: 'user',
        relativePath: cards[0]!.relativePath,
      }).record,
    ).toMatchObject({ shaderFingerprints: [L1], passNames: ['GBufferPass'] });
    const listSpaces = () => [space];
    const query = new KnowledgeQueryService({
      listSpaces,
      index: new KnowledgeIndexService({ listSpaces, snapshotPath: () => path.join(root, '.index.json') }),
      readTopics: async () => ({ document: { topics: [], assignments: [] } as never, revision: 'none' }),
    });

    for (const args of [{ shaderFingerprints: [L1.toUpperCase()] }, { passNames: ['gbufferpass'] }]) {
      const result = await query.query(toKnowledgeQueryRequest(args));
      expect(result.hits.map((hit) => hit.title)).toEqual(['shader']);
      expect(result.hits[0]!.lanes).toEqual(['Structural']);
    }
    expect((await query.query(toKnowledgeQueryRequest({ passNames: ['Bloom'] }))).hits).toEqual([]);
  });
});
