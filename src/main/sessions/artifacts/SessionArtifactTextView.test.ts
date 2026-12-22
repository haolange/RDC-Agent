import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StorageIo } from '../../runtime/StorageIo';
import { readArtifactPage } from '../../testing/readArtifactPage';
import { SessionArtifactResolver } from './SessionArtifactResolver';
import { resetSessionArtifactQuotaLedger } from './SessionArtifactQuota';

const roots: string[] = [];
afterEach(() => {
  resetSessionArtifactQuotaLedger();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-artifact-text-'));
  roots.push(root);
  const resolver = new SessionArtifactResolver({
    resolveSessionPath: (id) => (id === 'owner' ? root : null),
    io: new StorageIo(),
  });
  const uri = 'session://tool-outputs/source.json';
  const write = (text: string) => {
    const content = JSON.stringify(toolResult([{ type: 'text', text: JSON.stringify({ payload: text }) }], false));
    return resolver.write(
      'owner',
      uri,
      JSON.stringify({ encoding: 'json-chunks', chunks: [content.slice(0, 17), content.slice(17)] }),
    );
  };
  return { resolver, uri, write };
}

function toolResult(content: unknown[], truncated: boolean) {
  return {
    owner: 'owner',
    source: { toolName: 'test', toolCallId: 'source' },
    hash: 'f'.repeat(64),
    size: 16,
    mime: 'application/json',
    content,
    details: { truncated },
  };
}

describe('hash-bound artifact text views and searches', () => {
  it('searches the sole text of a chunked tool result with separate source and view provenance', () => {
    const { resolver } = fixture();
    const source = '第一行\r\n{"truncated":false,"value":"needle"}\r\nneedle';
    const content = JSON.stringify(toolResult([{ type: 'text', text: source }], true));
    const file = JSON.stringify({ encoding: 'json-chunks', chunks: [content.slice(0, 23), content.slice(23)] });
    const saved = resolver.write('owner', 'session://tool-outputs/result.json', file);
    const first = readArtifactPage(resolver, 'owner', saved.uri, {
      expectedHash: saved.hash,
      search: 'needle',
      limit: 1,
      decodeJson: true,
    });
    expect(first.hash).toBe(saved.hash);
    expect(first.textView).toMatchObject({
      pointer: '/content/0/text',
      sha256: sha(source),
      bytes: Buffer.byteLength(source),
      sourceResultTruncated: true,
    });
    expect(first.textView?.layers.map((layer) => layer.kind)).toEqual(['file', 'json-chunks', 'json-string']);
    expect(first.textView?.layers[0].sha256).toBe(sha(file));
    expect(first.search).toMatchObject({ totalMatches: 2, returnedMatches: 1 });
    expect(first.next).toBeDefined();
    const next = readArtifactPage(resolver, 'owner', saved.uri, {
      expectedHash: saved.hash,
      search: 'needle',
      limit: 1,
      decodeJson: true,
      ...first.next,
    });
    expect(next.search).toMatchObject({ totalMatches: 2, returnedMatches: 1 });
    expect(next.next).toBeUndefined();
    const quoted = readArtifactPage(resolver, 'owner', saved.uri, {
      expectedHash: saved.hash,
      search: '"truncated":false',
      decodeJson: true,
    });
    expect(quoted.search?.totalMatches).toBe(1);
    expect(quoted.textView?.sourceResultTruncated).toBe(true);
    expect(() =>
      readArtifactPage(resolver, 'other', saved.uri, { expectedHash: saved.hash, search: 'needle' }),
    ).toThrow('ARTIFACT_SESSION_DENIED');
    expect(() =>
      readArtifactPage(resolver, 'owner', saved.uri, { expectedHash: '0'.repeat(64), search: 'needle' }),
    ).toThrow('ARTIFACT_HASH_MISMATCH');
    const unpinned = readArtifactPage(resolver, 'owner', saved.uri, { search: 'needle', decodeJson: true });
    expect(unpinned.search?.totalMatches).toBe(2);
    expect(unpinned.textView?.sha256).toBe(sha(source));
  });

  it('shows the whole value of a tool result with several text blocks and selects one by pointer', () => {
    const { resolver } = fixture();
    const multi = resolver.write(
      'owner',
      'session://tool-outputs/multi.json',
      JSON.stringify(
        toolResult(
          [
            { type: 'text', text: 'first needle' },
            { type: 'text', text: 'second needle' },
          ],
          false,
        ),
      ),
    );
    const whole = readArtifactPage(resolver, 'owner', multi.uri, {
      expectedHash: multi.hash,
      search: 'needle',
      decodeJson: true,
    });
    expect(whole.textView?.pointer).toBe('');
    expect(whole.search?.totalMatches).toBe(2);
    const selected = readArtifactPage(resolver, 'owner', multi.uri, {
      expectedHash: multi.hash,
      textPointer: '/content/1/text',
      search: 'needle',
    });
    expect(selected.textView).toMatchObject({
      pointer: '/content/1/text',
      sha256: sha('second needle'),
      sourceResultTruncated: false,
    });
    expect(selected.search?.totalMatches).toBe(1);
    const plain = resolver.write('owner', 'session://tool-outputs/plain.json', '{"value":"needle"}');
    const result = readArtifactPage(resolver, 'owner', plain.uri, { expectedHash: plain.hash, search: 'needle' });
    expect(result.search?.totalMatches).toBe(1);
    expect(result.textView).toBeUndefined();
  });

  it('searches the complete decoded string, distinguishes hashes, and treats regex syntax literally', () => {
    const { resolver, uri, write } = fixture();
    const source = 'prefix a.*b\n' + 'unrelated text\n'.repeat(4000) + 'suffix a.*b\n';
    const saved = write(source);
    const result = readArtifactPage(resolver, 'owner', uri, {
      expectedHash: saved.hash,
      textPointer: '/payload',
      search: 'a.*b',
    });
    expect(result.hash).toBe(saved.hash);
    expect(result.textView).toMatchObject({
      pointer: '/content/0/text/payload',
      sha256: sha(source),
      bytes: Buffer.byteLength(source),
    });
    expect(result.textView?.layers.map((layer) => layer.kind)).toEqual([
      'file',
      'json-chunks',
      'json-text',
      'json-string',
    ]);
    expect(result.search).toMatchObject({ query: 'a.*b', totalMatches: 2, returnedMatches: 2 });
    const body = JSON.parse(result.text!);
    expect(body.matches.map((match: { line: number }) => match.line)).toEqual([1, 4002]);
    expect(result.truncated).toBe(false);
    expect(result.next).toBeUndefined();
    expect(readArtifactPage(resolver, 'owner', uri, { expectedHash: saved.hash }).text).not.toBe(source);
    expect(result.textView?.pointer).toBe('/content/0/text/payload');
  });

  it('reconstructs exact decoded UTF-8 including CRLF with bounded Unicode-safe cursors', () => {
    const { resolver, uri, write } = fixture();
    const source = '汉😀abc\r\n' + '界😀'.repeat(30) + '\r\nend';
    const saved = write(source);
    let cursor = { offset: 1, column: 0 };
    let reconstructed = '';
    for (let count = 0; count < 100; count++) {
      const result = readArtifactPage(resolver, 'owner', uri, {
        expectedHash: saved.hash,
        textPointer: '/payload',
        maxBytes: 11,
        ...cursor,
      });
      expect(Buffer.byteLength(result.text!)).toBeLessThanOrEqual(11);
      reconstructed += result.text;
      if (!result.next) break;
      expect(result.next).not.toEqual(cursor);
      cursor = result.next;
    }
    expect(reconstructed).toBe(source);
    expect(sha(reconstructed)).toBe(sha(source));
  });

  it('reports exhaustive match counts with bounded pages and no repeated or lost matches', () => {
    const { resolver, uri, write } = fixture();
    const source = '汉😀 needle '.repeat(1000);
    const saved = write(source);
    let cursor = { offset: 1, column: 0 };
    const positions: number[] = [];
    for (let count = 0; count < 1000; count++) {
      const result = readArtifactPage(resolver, 'owner', uri, {
        expectedHash: saved.hash,
        textPointer: '/payload',
        search: 'needle',
        limit: 20,
        maxBytes: 1024,
        ...cursor,
      });
      expect(result.search?.totalMatches).toBe(1000);
      expect(Buffer.byteLength(result.text!)).toBeLessThanOrEqual(1024);
      positions.push(...JSON.parse(result.text!).matches.map((match: { column: number }) => match.column));
      if (!result.next) break;
      expect(result.next).not.toEqual(cursor);
      cursor = result.next;
    }
    expect(positions).toHaveLength(1000);
    expect(new Set(positions).size).toBe(1000);
    expect(positions[0]).toBe(source.indexOf('needle'));
    expect(positions.at(-1)).toBe(source.lastIndexOf('needle'));
  });

  it('shows JSON held in a tool result text as indented lines so each field is its own searchable line', () => {
    const { resolver } = fixture();
    const record = { event_id: 17, shader_out: { color_rgba: [1, 1, 1, 0] }, depth_test_failed: true };
    const source = JSON.stringify({ history: [{ padding: 'x'.repeat(20000) }, record] });
    const saved = resolver.write(
      'owner',
      'session://tool-outputs/history.json',
      JSON.stringify(toolResult([{ type: 'text', text: source }], false)),
    );
    const result = readArtifactPage(resolver, 'owner', saved.uri, {
      expectedHash: saved.hash,
      search: '"event_id": 17',
      decodeJson: true,
      maxBytes: 16 * 1024,
    });
    const matches = JSON.parse(result.text!).matches as Array<{ excerpt: string }>;
    expect(matches).toHaveLength(1);
    expect(matches[0].excerpt).toContain('"event_id": 17');
    const shown = JSON.stringify(JSON.parse(source), null, 2);
    expect(result.textView).toMatchObject({ pointer: '/content/0/text', sha256: sha(shown) });
    expect(Buffer.byteLength(result.text!)).toBeLessThanOrEqual(16 * 1024);
  });

  it('keeps owner/hash/MIME/pointer validation ahead of derived access without requiring a hash', () => {
    const { resolver, uri, write } = fixture();
    const saved = write('text');
    expect(() => readArtifactPage(resolver, 'other', uri, { expectedHash: saved.hash, search: 'text' })).toThrow(
      'ARTIFACT_SESSION_DENIED',
    );
    expect(readArtifactPage(resolver, 'owner', uri, { search: 'text' }).search?.totalMatches).toBeGreaterThan(0);
    expect(readArtifactPage(resolver, 'owner', uri, { textPointer: '/payload' }).textView?.pointer).toBe(
      '/content/0/text/payload',
    );
    expect(() => readArtifactPage(resolver, 'owner', uri, { expectedHash: '0'.repeat(64), search: 'text' })).toThrow(
      'ARTIFACT_HASH_MISMATCH',
    );
    for (const pointer of ['/constructor', '/missing']) {
      expect(() =>
        readArtifactPage(resolver, 'owner', uri, { expectedHash: saved.hash, textPointer: pointer }),
      ).toThrow('ARTIFACT_JSON_POINTER_INVALID');
    }
    const plain = resolver.write('owner', 'session://tool-outputs/plain.txt', 'safe');
    expect(() => readArtifactPage(resolver, 'owner', plain.uri, { expectedHash: plain.hash, textPointer: '' })).toThrow(
      'ARTIFACT_MIME_DENIED',
    );
  });

  it('retains genuine zero matches, rejects invalid queries and never evaluates selected text', () => {
    const { resolver, uri, write } = fixture();
    const source = 'throw new Error("data only");\n';
    const saved = write(source);
    const result = readArtifactPage(resolver, 'owner', uri, {
      expectedHash: saved.hash,
      textPointer: '/payload',
      search: 'absent',
    });
    expect(result.search).toMatchObject({ totalMatches: 0, returnedMatches: 0 });
    expect(result.truncated).toBe(false);
    expect(result.next).toBeUndefined();
    for (const search of ['', '\n', 'x'.repeat(257)]) {
      expect(() => readArtifactPage(resolver, 'owner', uri, { expectedHash: saved.hash, search })).toThrow(
        'ARTIFACT_URI_INVALID',
      );
    }
    expect(readArtifactPage(resolver, 'owner', uri, { expectedHash: saved.hash, textPointer: '/payload' }).text).toBe(
      source,
    );
  });

  it('searches ordinary text and preserves explicit producer truncation for decoded data', () => {
    const { resolver } = fixture();
    const plain = resolver.write('owner', 'session://tool-outputs/log.txt', 'needle\r\nNEEDLE\r\nneedle');
    const found = readArtifactPage(resolver, 'owner', plain.uri, { expectedHash: plain.hash, search: 'needle' });
    expect(found.search?.totalMatches).toBe(2);
    expect(found.textView).toBeUndefined();
    // A page too small for a match still returns that match, with its context shortened.
    const tight = readArtifactPage(resolver, 'owner', plain.uri, {
      expectedHash: plain.hash,
      search: 'needle',
      maxBytes: 4,
    });
    expect(tight.search).toMatchObject({ totalMatches: 2, returnedMatches: 1 });
    expect(tight.text).toContain('needle');
    const truncated = resolver.write(
      'owner',
      'session://tool-outputs/truncated.json',
      JSON.stringify({
        owner: 'owner',
        source: { toolName: 'test', toolCallId: 'source' },
        hash: 'f'.repeat(64),
        size: 16,
        mime: 'application/json',
        content: [],
        details: { truncated: true },
        payloadText: 'recorded excerpt',
      }),
    );
    const view = readArtifactPage(resolver, 'owner', truncated.uri, {
      expectedHash: truncated.hash,
      textPointer: '/payloadText',
    });
    expect(view.textView?.sourceResultTruncated).toBe(true);
    const imageEnvelope = resolver.write(
      'owner',
      'session://tool-outputs/image.json',
      JSON.stringify({
        owner: 'owner',
        source: { toolName: 'test', toolCallId: 'image' },
        hash: 'a'.repeat(64),
        size: 0,
        mime: 'image/png',
        content: [],
        details: {},
        caption: 'data',
      }),
    );
    expect(() =>
      readArtifactPage(resolver, 'owner', imageEnvelope.uri, {
        expectedHash: imageEnvelope.hash,
        textPointer: '/caption',
      }),
    ).toThrow('ARTIFACT_MIME_DENIED');
    expect(() =>
      readArtifactPage(resolver, 'owner', imageEnvelope.uri, { expectedHash: imageEnvelope.hash, search: 'data' }),
    ).toThrow('ARTIFACT_MIME_DENIED');
    const malformed = resolver.write(
      'owner',
      'session://tool-outputs/unicode.json',
      JSON.stringify({ text: '\ud800' }),
    );
    expect(() =>
      readArtifactPage(resolver, 'owner', malformed.uri, { expectedHash: malformed.hash, textPointer: '/text' }),
    ).toThrow('ARTIFACT_JSON_INVALID');
  });
});
