import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decodeArtifactJson, readArtifactJsonView } from './SessionArtifactJsonInspection';

const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
function envelope(content: unknown[], truncated = false) {
  return {
    owner: 'session-a',
    source: { toolName: 'shell', toolCallId: 'calculation' },
    hash: 'a'.repeat(64),
    size: 16,
    mime: 'application/json',
    content,
    details: { truncated },
  };
}
const chunked = (value: unknown) => {
  const encoded = JSON.stringify(value);
  return Buffer.from(JSON.stringify({ encoding: 'json-chunks', chunks: [encoded.slice(0, 20), encoded.slice(20)] }));
};
const view = (value: unknown, pointer?: string) => readArtifactJsonView(Buffer.from(JSON.stringify(value)), pointer);

describe('JSON artifact view', () => {
  it('shows the decoded text block of a chunked tool result without a pointer, with layer hashes', () => {
    const text = '汉字\r\nplain "quoted" text';
    const encoded = JSON.stringify(envelope([{ type: 'text', text }], true));
    const bytes = chunked(envelope([{ type: 'text', text }], true));
    const result = readArtifactJsonView(bytes);
    expect(result.text).toBe(text);
    expect(result.view).toMatchObject({
      pointer: '/content/0/text',
      sha256: sha(text),
      bytes: Buffer.byteLength(text),
      sourceResultTruncated: true,
    });
    expect(result.view.layers).toEqual([
      { kind: 'file', bytes: bytes.length, sha256: sha(bytes) },
      { kind: 'json-chunks', bytes: Buffer.byteLength(encoded), sha256: sha(encoded) },
      { kind: 'json-string', pointer: '/content/0/text', bytes: Buffer.byteLength(text), sha256: sha(text) },
    ]);
  });

  it('shows a receipt body that holds JSON expanded as indented JSON', () => {
    const body = JSON.stringify({ events: [{ id: 1 }, { id: 2 }], note: JSON.stringify({ deep: [1] }) });
    const result = view({ status: 'ok', body });
    expect(result.text).toBe(
      JSON.stringify({ status: 'ok', body: { events: [{ id: 1 }, { id: 2 }], note: { deep: [1] } } }, null, 2),
    );
    expect(result.view.pointer).toBe('');
  });

  it('walks a pointer through a string layer and records the parsed layer', () => {
    const body = JSON.stringify({ events: [{ id: 1 }, { id: 2 }] });
    const result = view({ body }, '/body/events/0');
    expect(JSON.parse(result.text)).toEqual({ id: 1 });
    expect(result.view.pointer).toBe('/body/events/0');
    expect(result.view.layers.map((layer) => [layer.kind, layer.pointer])).toEqual([
      ['file', undefined],
      ['json-text', '/body'],
      ['json-string', '/body/events/0'],
    ]);
  });

  it('shows a selected plain string exactly and a selected non-string value as JSON', () => {
    const text = 'line one\r\nline "two"';
    expect(view({ a: { b: text, n: 3 } }, '/a/b').text).toBe(text);
    expect(view({ a: { b: text, n: 3 } }, '/a/n').text).toBe('3');
    expect(view({ 'a/b': { '~key': 'x' } }, '/a~1b/~0key').text).toBe('x');
  });

  it("starts a tool result's pointer inside its text block and falls back to the result's own fields", () => {
    const text = JSON.stringify({ events: [{ id: 7 }], source: 'shader.hlsl' });
    const bytes = Buffer.from(JSON.stringify(envelope([{ type: 'text', text }])));
    const short = readArtifactJsonView(bytes, '/events/0');
    const full = readArtifactJsonView(bytes, '/content/0/text/events/0');
    expect(JSON.parse(short.text)).toEqual({ id: 7 });
    expect(short.text).toBe(full.text);
    expect(short.view.pointer).toBe('/content/0/text/events/0');
    expect(readArtifactJsonView(bytes, '/source').text).toBe('shader.hlsl');
    expect(JSON.parse(readArtifactJsonView(bytes, '/details').text)).toEqual({ truncated: false });
    expect(() => readArtifactJsonView(bytes, '/nothing')).toThrow(
      /No "nothing" at \/content\/0\/text; it is an object with keys: events, source/,
    );
  });

  it('shows the whole value of a tool result without exactly one text block', () => {
    const result = view(
      envelope([
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' },
      ]),
    );
    expect(result.view.pointer).toBe('');
    expect(JSON.parse(result.text).content).toHaveLength(2);
  });

  it('names the keys that are there when a key is missing', () => {
    expect(() => view({ alpha: 1, beta: 2 }, '/gamma')).toThrow(
      'No "gamma" at /; it is an object with keys: alpha, beta.',
    );
    expect(() => view({ list: [1, 2, 3] }, '/list/x')).toThrow('No "x" at /list; it is an array of length 3.');
    expect(() => view({ n: 3 }, '/n/x')).toThrow('No "x" at /n; it is a number.');
    for (const pointer of ['/constructor', '/__proto__']) {
      expect(() => view({ a: 1 }, pointer)).toThrow('ARTIFACT_JSON_POINTER_INVALID');
    }
  });

  it('follows a pointer written too shallow to the one deeper key of that name and reports the real path', () => {
    const value = {
      completionDeclaration: { result: JSON.stringify({ outputs: { a: 1 }, notes: ['x'] }) },
      other: { n: 1 },
    };
    const found = view(value, '/outputs/a');
    expect(JSON.parse(found.text)).toBe(1);
    expect(found.view).toMatchObject({
      pointer: '/outputs/a',
      resolvedPointer: '/completionDeclaration/result/outputs/a',
    });
    expect(view(value, '/completionDeclaration/result/outputs').view.resolvedPointer).toBeUndefined();
  });

  it('lists the paths when a shallow key exists in several places and does not descend into array indexes', () => {
    const value = { a: { outputs: 1 }, b: { c: { outputs: 2 } }, list: [{ x: 1 }] };
    expect(() => view(value, '/outputs')).toThrow(/"outputs" exists below it at \/a\/outputs, \/b\/c\/outputs/);
    expect(() => view(value, '/list/1')).toThrow('No "1" at /list; it is an array of length 1.');
    expect(() => view({ a: { deep: { x: 1 } } }, '/missing')).toThrow('No "missing" at /; it is an object');
  });

  it('treats a key past the search depth as not found', () => {
    let nested: unknown = { target: 1 };
    for (let level = 0; level < 8; level += 1) nested = { [`n${level}`]: nested };
    expect(() => view(nested, '/target')).toThrow('No "target" at /');
  });

  it('says a plain-text layer has no keys instead of parsing it', () => {
    expect(() => view({ body: 'just words' }, '/body/events')).toThrow(
      '/body is plain text, not JSON, so it has no "events".',
    );
  });

  it('rejects malformed pointers and over-long pointers', () => {
    for (const pointer of ['a/b', '/a~2b', '/a~', '/'.repeat(257)]) {
      expect(() => view({ a: 1 }, pointer)).toThrow('ARTIFACT_JSON_POINTER_INVALID');
    }
  });

  it('fails closed on invalid UTF-8, invalid JSON, malformed chunk envelopes and invalid selected Unicode', () => {
    expect(() => readArtifactJsonView(Buffer.from([0xff]))).toThrow('ARTIFACT_JSON_INVALID');
    expect(() => readArtifactJsonView(Buffer.from('{"a":'))).toThrow('ARTIFACT_JSON_INVALID');
    expect(() => readArtifactJsonView(Buffer.from('{"encoding":"json-chunks","chunks":[1]}'))).toThrow(
      'ARTIFACT_JSON_INVALID',
    );
    expect(() => view({ text: '\ud800' }, '/text')).toThrow('ARTIFACT_JSON_INVALID');
  });

  it('keeps producer truncation distinct from a successful parse of the outer JSON', () => {
    const bytes = Buffer.from(
      JSON.stringify(envelope([{ type: 'text', text: '{"values":[1,... [truncated 40 bytes] ...]}' }], true)),
    );
    const result = readArtifactJsonView(bytes);
    expect(result.view.sourceResultTruncated).toBe(true);
    expect(result.text).toContain('[truncated 40 bytes]');
    expect(() => readArtifactJsonView(bytes, '/content/0/text/values')).toThrow('ARTIFACT_JSON_POINTER_INVALID');
  });

  it('bounds expansion without returning a partial view', () => {
    expect(() => readArtifactJsonView(Buffer.from(JSON.stringify(Array(100_001).fill(0))))).toThrow(
      'ARTIFACT_JSON_INSPECTION_LIMIT',
    );
  });

  it('keeps decodeArtifactJson as the layered decoder with its own bounds', () => {
    const bytes = Buffer.from(JSON.stringify({ payload: '{"x":1}' }));
    expect(decodeArtifactJson(bytes, ['/payload']).value).toEqual({ x: 1 });
    expect(() => decodeArtifactJson(Buffer.from('{}'), Array(5).fill(''))).toThrow('ARTIFACT_JSON_INSPECTION_LIMIT');
  });
});
