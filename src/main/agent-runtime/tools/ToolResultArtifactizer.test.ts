import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { TOOL_RESULT_ARTIFACTIZE_THRESHOLD_BYTES } from '../../sessions/artifacts/sessionArtifactContract';
import { SessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';
import { resetSessionArtifactQuotaLedger } from '../../sessions/artifacts/SessionArtifactQuota';
import { StorageIo } from '../../runtime/StorageIo';
import {
  grantDelegatedArtifactAccess,
  resolveDelegatedArtifactRead,
} from '../../sessions/artifacts/DelegatedArtifactAccess';
import { readArtifactPage } from '../../testing/readArtifactPage';
import { toolFailure } from '../../runtime/toolFailure';
import { artifactizeToolResult } from './ToolResultArtifactizer';

const roots: string[] = [];
afterEach(() => {
  resetSessionArtifactQuotaLedger();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function resolverFor(sessionPath: string): SessionArtifactResolver {
  return new SessionArtifactResolver({
    resolveSessionPath: (sessionId) => (sessionId === 'sess-1' ? sessionPath : null),
    io: new StorageIo(),
  });
}

it('preserves structured preview references after offloading a large image result', () => {
  const sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-offload-'));
  roots.push(sessionPath);
  fs.writeFileSync(path.join(sessionPath, 'session.json'), '{}');
  const imagePreviews = [{ previewId: 'abc123', fileName: 'pixel.png', mimeType: 'image/png' }];
  const result = artifactizeToolResult({
    sessionId: 'sess-1',
    toolCallId: 'image',
    toolName: 'read_image',
    resolver: resolverFor(sessionPath),
    thresholdBytes: 1,
    result: { content: [{ type: 'text', text: 'large result' }], details: { imagePreviews } },
  });
  expect(result.details).toMatchObject({ artifactized: true, imagePreviews });
});

it('keeps the human gist of an offloaded result so the card can still name the page it read', () => {
  const sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'display-offload-'));
  roots.push(sessionPath);
  fs.writeFileSync(path.join(sessionPath, 'session.json'), '{}');
  const details = {
    kind: 'fetch',
    url: 'https://platform.claude.com/docs/en/models/overview',
    title: 'Models overview',
    status: 200,
    bytes: 19_000,
  };
  const result = artifactizeToolResult({
    sessionId: 'sess-1',
    toolCallId: 'fetch',
    toolName: 'web_fetch',
    resolver: resolverFor(sessionPath),
    thresholdBytes: 1,
    result: { content: [{ type: 'text', text: 'page text' }], details },
  });
  expect(result.details).toMatchObject({
    artifactized: true,
    display: { kind: 'fetch', url: details.url, title: 'Models overview', status: 200 },
  });
  expect(JSON.stringify((result.details as { display: unknown }).display)).not.toContain('bytes');
});

function pngWithTextBytes(count: number): Buffer {
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const type = Buffer.from('tEXt');
  const body = Buffer.concat([Buffer.from('note\0'), Buffer.alloc(count, 0x61)]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  let crc = 0xffffffff;
  for (const byte of Buffer.concat([type, body])) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([png.subarray(0, 33), length, type, body, checksum, png.subarray(33)]);
}

describe('ToolResultArtifactizer', () => {
  it('pins delegated text reads to the grant without asking the model to transcribe a hash', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-delegated-text-'));
    roots.push(root);
    fs.writeFileSync(path.join(root, 'session.json'), '{}');
    const resolver = resolverFor(root);
    const release = grantDelegatedArtifactAccess('reader', 'sess-1', [], [], resolver);
    try {
      const text = 'page'.repeat(TOOL_RESULT_ARTIFACTIZE_THRESHOLD_BYTES);
      const output = artifactizeToolResult({
        sessionId: 'reader',
        toolCallId: 'web',
        toolName: 'web_fetch',
        result: { content: [{ type: 'text', text }], details: {} },
        resolver,
      });
      const receipt = (output.content[0] as { text: string }).text;
      const selection = JSON.parse(receipt.split('\n').find((line) => line.startsWith('{"uri":'))!);
      expect(selection).not.toHaveProperty('expectedHash');
      const access = resolveDelegatedArtifactRead('reader', selection.uri);
      expect(access.expectedHash).toMatch(/^[a-f0-9]{64}$/);
      expect(
        readArtifactPage(resolver, access.sessionId, selection.uri, { ...selection, expectedHash: access.expectedHash })
          .hash,
      ).toBe(access.expectedHash);
      expect(() => resolveDelegatedArtifactRead('reader', selection.uri, access.expectedHash!.slice(0, 36))).toThrow(
        'ARTIFACT_HASH_MISMATCH',
      );
    } finally {
      release();
    }
  });
  it('delivers executable decoded-text selections for offloaded pages without changing their bytes', () => {
    const sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-art-text-view-'));
    roots.push(sessionPath);
    fs.writeFileSync(path.join(sessionPath, 'session.json'), '{}');
    const resolver = resolverFor(sessionPath);
    const sourcePage =
      'Whole file: 10000 lines; displayed 500 lines only\r\n' + 'shader \\"text\\" 😀\r\n'.repeat(2500);
    const original = { content: [{ type: 'text' as const, text: sourcePage }], details: { truncated: true } };
    const result = artifactizeToolResult({
      sessionId: 'sess-1',
      toolCallId: 'page',
      toolName: 'read_file',
      result: original,
      resolver,
    });
    const text = result.content.find((block) => block.type === 'text');
    expect(text?.type).toBe('text');
    const selection = JSON.parse(
      (text as { text: string }).text.split('\n').find((line) => line.startsWith('{"uri":'))!,
    );
    expect(selection).toEqual({
      uri: 'session://tool-outputs/page.json',
      expectedHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      textPointer: '/content/0/text',
    });
    let restored = '';
    let cursor = { offset: 1, column: 0 };
    for (;;) {
      const page = readArtifactPage(resolver, 'sess-1', selection.uri, { ...selection, ...cursor });
      restored += page.text;
      if (!page.next) break;
      cursor = page.next;
    }
    expect(restored).toBe(sourcePage);
    expect((text as { text: string }).text).toContain('not omitted source-file ranges or domain validation');
    expect(() =>
      readArtifactPage(resolver, 'sess-1', selection.uri, { ...selection, expectedHash: '0'.repeat(64) }),
    ).toThrow('ARTIFACT_HASH_MISMATCH');
    expect(() => readArtifactPage(resolver, 'other-session', selection.uri, selection)).toThrow();
    const stored = JSON.parse(fs.readFileSync(resolver.resolve('sess-1', selection.uri).absolutePath, 'utf8'));
    expect(JSON.parse(stored.chunks.join('')).details).toEqual(original.details);
  });

  it('bounds text selections and keeps each pointer at its actual content index', () => {
    const sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-art-text-pointers-'));
    roots.push(sessionPath);
    fs.writeFileSync(path.join(sessionPath, 'session.json'), '{}');
    const result = artifactizeToolResult({
      sessionId: 'sess-1',
      toolCallId: 'blocks',
      toolName: 'unknown',
      thresholdBytes: 1,
      resolver: resolverFor(sessionPath),
      result: {
        content: [
          { type: 'text', text: '' },
          ...Array.from({ length: 12 }, () => ({ type: 'text' as const, text: 'body' })),
        ],
      },
    });
    const hint = (result.content[0] as { text: string }).text;
    const selections = hint
      .split('\n')
      .filter((line) => line.startsWith('{"uri":'))
      .map((line) => JSON.parse(line));
    expect(selections.map((item) => item.textPointer)).toEqual(
      Array.from({ length: 8 }, (_, index) => `/content/${index + 1}/text`),
    );
  });

  it('pins a small read_image, keeps its pixels, and lists the image leaf', () => {
    const sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-art-small-image-'));
    roots.push(sessionPath);
    fs.writeFileSync(path.join(sessionPath, 'session.json'), '{}');
    const resolver = resolverFor(sessionPath);
    const image = { type: 'image' as const, data: Buffer.from('tiny-png').toString('base64'), mimeType: 'image/png' };
    const original = { content: [{ type: 'text' as const, text: 'Viewed image' }, image] };
    const result = artifactizeToolResult({
      sessionId: 'sess-1',
      toolCallId: 'small-image',
      toolName: 'read_image',
      result: original,
      resolver,
      pinBelowThreshold: true,
    });
    const hash = crypto.createHash('sha256').update(Buffer.from(image.data, 'base64')).digest('hex');
    const uri = `session://tool-outputs/image-${hash}.png`;
    expect(result.content).toContainEqual(image);
    expect(
      result.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n'),
    ).toContain(`${uri}\nsha256:${hash}`);
    const release = grantDelegatedArtifactAccess('reviewer', 'sess-1', [uri], [], resolver);
    try {
      expect(resolveDelegatedArtifactRead('reviewer', uri, hash).expectedHash).toBe(hash);
    } finally {
      release();
    }
  });

  it('leaves results at or below the 32 KiB threshold in place', () => {
    const sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-art-below-'));
    roots.push(sessionPath);
    const small = {
      content: [{ type: 'text' as const, text: 'hello' }],
      details: { path: 'a.txt' },
    };
    const result = artifactizeToolResult({
      sessionId: 'sess-1',
      toolCallId: 'tc-small',
      toolName: 'read_file',
      result: small,
      resolver: resolverFor(sessionPath),
    });
    expect(result).toEqual(small);
    expect(result.details).toMatchObject({ path: 'a.txt' });
    expect(fs.existsSync(path.join(sessionPath, 'session-artifacts'))).toBe(false);
  });

  it('pins a small native result without hiding its inline data', () => {
    const sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-art-pin-'));
    roots.push(sessionPath);
    fs.writeFileSync(path.join(sessionPath, 'session.json'), '{}');
    const resolver = resolverFor(sessionPath);
    const original = {
      content: [{ type: 'text' as const, text: '{"pixel":0.25}' }],
      details: { operation: 'texture.get_region_values', exitCode: 0 },
    };
    const result = artifactizeToolResult({
      sessionId: 'sess-1',
      toolCallId: 'tc-native',
      toolName: 'gpu',
      result: original,
      resolver,
      pinBelowThreshold: true,
    });
    expect(result.content[0]).toEqual(original.content[0]);
    const pinned = (result.details as { evidenceArtifact: { ref: string; hash: string } }).evidenceArtifact;
    expect(pinned.ref).toBe('session://tool-outputs/tc-native.json');
    expect(pinned).toMatchObject({ owner: 'sess-1', ownerScope: 'product-session', source: { toolName: 'gpu' } });
    expect(result.content[1]).toEqual({ type: 'text', text: `Evidence ref: ${pinned.ref}\nhash: ${pinned.hash}` });
    const read = readArtifactPage(resolver, 'sess-1', pinned.ref, { expectedHash: pinned.hash });
    const stored = JSON.parse(
      fs.readFileSync(path.join(sessionPath, 'session-artifacts', 'tool-outputs', 'tc-native.json'), 'utf8'),
    ) as { chunks: string[] };
    expect(JSON.parse(stored.chunks.join('')).content).toEqual(original.content);
    expect(read.hash).toBe(pinned.hash);
  });

  it.each([0, 7])('preserves interpreter source and actual output for granted review (exit %s)', (exitCode) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-interpreter-evidence-'));
    roots.push(root);
    fs.writeFileSync(path.join(root, 'session.json'), '{}');
    const resolver = resolverFor(root);
    const code = 'print("original source")\n';
    const content = [{ type: 'text' as const, text: 'unabridged actual output\n' }];
    const details = {
      exitCode,
      exitReason: 'exit',
      truncated: false,
      invocation: {
        kind: 'configured-local-interpreter-execution',
        language: 'python',
        code,
        codeSha256: crypto.createHash('sha256').update(code).digest('hex'),
        argsPrefix: [],
      },
    };
    const original = exitCode === 0 ? { content, details } : toolFailure('CODE_INTERPRETER_FAILED', content, details);
    const pinned = artifactizeToolResult({
      sessionId: 'sess-1',
      toolCallId: 'cpu-call',
      toolName: 'code_interpreter',
      result: original,
      resolver,
      pinBelowThreshold: true,
    });
    expect(pinned.isError === true).toBe(exitCode !== 0);
    const ref = (pinned.details as { evidenceArtifact: { ref: string; hash: string } }).evidenceArtifact;
    const release = grantDelegatedArtifactAccess('cpu-review', 'sess-1', [ref.ref], [], resolver);
    try {
      const grant = resolveDelegatedArtifactRead('cpu-review', ref.ref, ref.hash);
      const read = readArtifactPage(resolver, grant.sessionId, ref.ref, { expectedHash: grant.expectedHash });
      const envelope = JSON.parse(JSON.parse(read.text!).chunks.join(''));
      expect(envelope.source).toEqual({ toolName: 'code_interpreter', toolCallId: 'cpu-call' });
      expect(envelope.content).toEqual(original.content);
      expect(envelope.details).toEqual(original.details);
      expect(() => resolveDelegatedArtifactRead('cpu-review', ref.ref, '0'.repeat(64))).toThrow(
        'ARTIFACT_HASH_MISMATCH',
      );
      expect(() => resolveDelegatedArtifactRead('cpu-review', 'session://tool-outputs/ungranted.json')).toThrow(
        'ARTIFACT_SESSION_DENIED',
      );
    } finally {
      release();
    }
  });

  it('keeps the actual cleanup result when pinning fails at the file quota', () => {
    const sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-art-cleanup-quota-'));
    roots.push(sessionPath);
    fs.writeFileSync(path.join(sessionPath, 'session.json'), '{}');
    const resolver = new SessionArtifactResolver({ resolveSessionPath: () => sessionPath, maxToolOutputFiles: 1 });
    const old = resolver.write('sess-1', 'session://tool-outputs/history.json', '{}');
    const original = {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({ result: { ok: true, result_kind: 'shader_debug.finish', data: {} } }),
        },
      ],
      details: {
        operation: 'shader_debug.finish',
        exitCode: 0,
        receipt: { uri: 'session://investigation/receipts/independent.json', hash: 'a'.repeat(64) },
      },
    };
    const result = artifactizeToolResult({
      sessionId: 'sess-1',
      toolCallId: 'cleanup',
      toolName: 'gpu',
      result: original,
      resolver,
      pinBelowThreshold: true,
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContainEqual(original.content[0]);
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining('Tool execution already returned successfully'),
    });
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining('Verify any separately returned execution receipt independently'),
    });
    expect(result.details).toEqual({
      code: 'ARTIFACT_QUOTA_EXCEEDED',
      artifactized: false,
      executionResult: { isError: false, inline: true, detailsInline: true },
      originalDetails: original.details,
    });
    expect(readArtifactPage(resolver, 'sess-1', old.uri, { expectedHash: old.hash }).hash).toBe(old.hash);
    expect(fs.existsSync(path.join(sessionPath, 'session-artifacts', 'tool-outputs', 'cleanup.json'))).toBe(false);
  });

  it('reports execution and persistence separately without leaking an oversized result', () => {
    const sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-art-large-quota-'));
    roots.push(sessionPath);
    fs.writeFileSync(path.join(sessionPath, 'session.json'), '{}');
    const resolver = new SessionArtifactResolver({ resolveSessionPath: () => sessionPath, maxSessionBytes: 10 });
    const original = toolFailure('GPU_NATIVE_FAILURE', 'secret-payload'.repeat(5000), {
      receipt: { uri: 'session://investigation/receipts/independent.json', hash: 'a'.repeat(64) },
    });
    const result = artifactizeToolResult({
      sessionId: 'sess-1',
      toolCallId: 'large',
      toolName: 'unknown',
      result: original,
      resolver,
    });
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      code: 'ARTIFACT_QUOTA_EXCEEDED',
      executionResult: { isError: true, inline: false, detailsInline: true },
      originalDetails: original.details,
    });
    expect(JSON.stringify(result)).not.toContain('secret-payload');
    expect(JSON.stringify(result).length).toBeLessThan(2000);
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('already returned an error') });
  });

  it('explicitly omits oversized metadata as well as oversized output on persistence failure', () => {
    const sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-art-details-quota-'));
    roots.push(sessionPath);
    fs.writeFileSync(path.join(sessionPath, 'session.json'), '{}');
    const resolver = new SessionArtifactResolver({ resolveSessionPath: () => sessionPath, maxSessionBytes: 10 });
    const result = artifactizeToolResult({
      sessionId: 'sess-1',
      toolCallId: 'large-details',
      toolName: 'unknown',
      resolver,
      result: {
        content: [{ type: 'text', text: 'x'.repeat(40000) }],
        details: { large: 'unbounded-metadata'.repeat(3000) },
      },
    });
    expect(result.details).toMatchObject({ executionResult: { isError: false, inline: false, detailsInline: false } });
    expect(result.details).not.toHaveProperty('originalDetails');
    expect(JSON.stringify(result)).not.toContain('unbounded-metadata');
    expect(JSON.stringify(result).length).toBeLessThan(2000);
  });

  it('offloads oversized successful results to session://tool-outputs', () => {
    const sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-art-over-'));
    roots.push(sessionPath);
    fs.writeFileSync(path.join(sessionPath, 'session.json'), '{}');
    const huge = 'x'.repeat(TOOL_RESULT_ARTIFACTIZE_THRESHOLD_BYTES + 64);
    const result = artifactizeToolResult({
      sessionId: 'sess-1',
      toolCallId: 'tc-big',
      toolName: 'grep',
      result: {
        content: [{ type: 'text', text: huge }],
        details: { matched: 9 },
      },
      resolver: resolverFor(sessionPath),
    });
    expect(result.isError).not.toBe(true);
    expect(result.details).toMatchObject({
      artifactized: true,
      ref: 'session://tool-outputs/tc-big.json',
      owner: 'sess-1',
      source: { toolName: 'grep', toolCallId: 'tc-big' },
    });
    expect(String((result.details as { hash: string }).hash)).toMatch(/^[a-f0-9]{64}$/);
    const stored = fs.readFileSync(path.join(sessionPath, 'session-artifacts', 'tool-outputs', 'tc-big.json'), 'utf8');
    const reconstructed = (JSON.parse(stored) as { chunks: string[] }).chunks.join('');
    expect(reconstructed).toContain(huge);
    expect(stored.split('\n').every((line) => line.length < 25000)).toBe(true);
    expect(JSON.stringify(result.content).length).toBeLessThan(huge.length);
    const envelope = JSON.parse(reconstructed) as {
      owner: string;
      source: { toolName: string; toolCallId: string };
      hash: string;
      size: number;
      mime: string;
      content: unknown;
    };
    expect(envelope).toMatchObject({
      owner: 'sess-1',
      ownerScope: 'product-session',
      source: { toolName: 'grep', toolCallId: 'tc-big' },
      mime: 'application/json',
    });
    expect(envelope.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(envelope.size).toBeGreaterThan(TOOL_RESULT_ARTIFACTIZE_THRESHOLD_BYTES);
    const envelopeFileHash = crypto.createHash('sha256').update(stored, 'utf8').digest('hex');
    expect(envelope.hash).not.toBe(envelopeFileHash);
    expect(String((result.details as { hash: string }).hash)).toBe(envelopeFileHash);
    expect((result.details as { bytes: number }).bytes).toBe(envelope.size);
    const read = readArtifactPage(resolverFor(sessionPath), 'sess-1', 'session://tool-outputs/tc-big.json');
    expect(read.owner).toBeUndefined();
    expect(read.source).toBeUndefined();
    expect(read.hash).toBe(envelopeFileHash);
    expect(read.hash).not.toBe(envelope.hash);
    expect(read.bytes).toBe(Buffer.byteLength(stored));
    expect(read.mimeType).toBe(envelope.mime);
    expect(read.bytes).toBe(Buffer.byteLength(stored, 'utf8'));
  });

  it('fail-closes instead of silently truncating when offload cannot run', () => {
    const huge = 'y'.repeat(TOOL_RESULT_ARTIFACTIZE_THRESHOLD_BYTES + 8);
    const denied = artifactizeToolResult({
      sessionId: null,
      toolCallId: 'tc-nosess',
      toolName: 'shell',
      result: { content: [{ type: 'text', text: huge }] },
    });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).toMatch(/ARTIFACT_SESSION_DENIED/);
    expect(JSON.stringify(denied)).not.toContain(huge.slice(0, 80));
  });
  it('stores large child error output under root, grants exact readback and preserves critical tail', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-child-offload-'));
    roots.push(root);
    fs.writeFileSync(path.join(root, 'session.json'), '{}');
    const resolver = resolverFor(root);
    const release = grantDelegatedArtifactAccess('child-one', 'sess-1', [], [], resolver);
    try {
      const original = toolFailure(
        'SUBAGENT_FAILED',
        'z'.repeat(100000) + 'CRITICAL: same driver only; recheck on change',
      );
      const output = artifactizeToolResult({
        sessionId: 'child-one',
        toolCallId: 'same-call',
        toolName: 'grep',
        result: original,
        resolver,
      });
      expect(output.isError).toBe(true);
      const details = output.details as { code: string; ref: string; hash: string };
      expect(details.code).toBe('SUBAGENT_FAILED');
      const scope = resolveDelegatedArtifactRead('child-one', details.ref, details.hash);
      expect(scope.sessionId).toBe('sess-1');
      let lines: string[] = [];
      for (let offset = 1; ; offset += 2) {
        const page = readArtifactPage(resolver, scope.sessionId, details.ref, {
          expectedHash: details.hash,
          offset,
          limit: 2,
        });
        lines = [...lines, page.text!];
        if (!page.truncated) break;
      }
      const envelope = JSON.parse(JSON.parse(lines.join('\n')).chunks.join(''));
      expect(envelope.content).toEqual(original.content);
      expect(details.ref).not.toBe('session://tool-outputs/same-call.json');
    } finally {
      release();
    }
  });
  it('keeps explicit artifact vision content through result artifactization', () => {
    const visual = {
      content: [
        { type: 'text' as const, text: 'session://tool-outputs/diff.png sha256=verified ROI=whole-frame' },
        { type: 'image' as const, data: 'a'.repeat(50000), mimeType: 'image/png' },
      ],
    };
    expect(
      artifactizeToolResult({ sessionId: 'sess-1', toolCallId: 'visual', toolName: 'artifact_read', result: visual }),
    ).toBe(visual);
  });

  it.each(['read_image', 'code_interpreter'])(
    'preserves oversized %s image blocks for the model while offloading the full result',
    (toolName) => {
      const sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-art-vision-'));
      roots.push(sessionPath);
      fs.writeFileSync(path.join(sessionPath, 'session.json'), '{}');
      const resolver = resolverFor(sessionPath);
      const image = { type: 'image' as const, data: pngWithTextBytes(40000).toString('base64'), mimeType: 'image/png' };
      const result = artifactizeToolResult({
        sessionId: 'sess-1',
        toolCallId: `vision-${toolName}`,
        toolName,
        result: { content: [{ type: 'text', text: 'Viewed current image' }, image] },
        resolver,
      });
      expect(result.isError).not.toBe(true);
      expect(result.content).toContainEqual(image);
      expect(result.details).toMatchObject({
        artifactized: true,
        ref: `session://tool-outputs/vision-${toolName}.json`,
      });
      const stored = JSON.parse(
        fs.readFileSync(path.join(sessionPath, 'session-artifacts', 'tool-outputs', `vision-${toolName}.json`), 'utf8'),
      ) as { chunks: string[] };
      const envelope = JSON.parse(stored.chunks.join('')) as { content: Array<{ ref?: string; hash?: string }> };
      expect(envelope.content[1]).toMatchObject({
        ref: `session://tool-outputs/image-${crypto.createHash('sha256').update(Buffer.from(image.data, 'base64')).digest('hex')}.png`,
      });
      const read = readArtifactPage(resolver, 'sess-1', envelope.content[1].ref!, {
        expectedHash: envelope.content[1].hash,
        includeImageData: true,
      });
      expect(read.imageData).toBe(image.data);
      const imageRef = envelope.content[1].ref!;
      const imageHash = envelope.content[1].hash!;
      expect(result.content[0]).toMatchObject({
        type: 'text',
        text: expect.stringContaining(`${imageRef}\nsha256:${imageHash}`),
      });
      const releaseWrapper = grantDelegatedArtifactAccess(
        'wrapper-reviewer',
        'sess-1',
        [`session://tool-outputs/vision-${toolName}.json`],
        [],
        resolver,
      );
      try {
        expect(() => resolveDelegatedArtifactRead('wrapper-reviewer', imageRef, imageHash)).toThrow(
          'ARTIFACT_SESSION_DENIED',
        );
      } finally {
        releaseWrapper();
      }
      const releaseImage = grantDelegatedArtifactAccess('image-reviewer', 'sess-1', [imageRef], [], resolver);
      try {
        const access = resolveDelegatedArtifactRead('image-reviewer', imageRef, imageHash);
        expect(
          readArtifactPage(resolver, access.sessionId, imageRef, {
            expectedHash: access.expectedHash,
            includeImageData: true,
          }).imageData,
        ).toBe(image.data);
        expect(() => resolveDelegatedArtifactRead('image-reviewer', imageRef, '0'.repeat(64))).toThrow(
          'ARTIFACT_HASH_MISMATCH',
        );
      } finally {
        releaseImage();
      }
    },
  );

  it('keeps a multi-megabyte image resolvable without crossing the JSON artifact cap', () => {
    const sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-art-large-image-'));
    roots.push(sessionPath);
    fs.writeFileSync(path.join(sessionPath, 'session.json'), '{}');
    const resolver = resolverFor(sessionPath);
    const image = {
      type: 'image' as const,
      data: pngWithTextBytes(2 * 1024 * 1024 + 64).toString('base64'),
      mimeType: 'image/png',
    };
    const result = artifactizeToolResult({
      sessionId: 'sess-1',
      toolCallId: 'large-image',
      toolName: 'read_image',
      result: { content: [{ type: 'text', text: 'Viewed frame' }, image] },
      resolver,
    });
    expect(result.isError).not.toBe(true);
    expect(result.content).toContainEqual(image);
    const manifestPath = path.join(sessionPath, 'session-artifacts', 'tool-outputs', 'large-image.json');
    expect(fs.statSync(manifestPath).size).toBeLessThan(2 * 1024 * 1024);
    const manifest = JSON.parse(
      (JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { chunks: string[] }).chunks.join(''),
    ) as {
      content: Array<{ ref?: string; hash?: string; bytes?: number }>;
    };
    const storedImage = manifest.content[1];
    expect(storedImage).toMatchObject({
      ref: `session://tool-outputs/image-${crypto.createHash('sha256').update(Buffer.from(image.data, 'base64')).digest('hex')}.png`,
      bytes: Buffer.from(image.data, 'base64').length,
    });
    expect(
      readArtifactPage(resolver, 'sess-1', storedImage.ref!, { expectedHash: storedImage.hash, includeImageData: true })
        .imageData,
    ).toBe(image.data);
  });

  it('removes its new image when the manifest cannot fit the session quota', () => {
    const sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-art-image-rollback-'));
    roots.push(sessionPath);
    fs.writeFileSync(path.join(sessionPath, 'session.json'), '{}');
    const bytes = pngWithTextBytes(40000);
    const resolver = new SessionArtifactResolver({
      resolveSessionPath: (sessionId) => (sessionId === 'sess-1' ? sessionPath : null),
      io: new StorageIo(),
      maxSessionBytes: bytes.length + 100,
    });
    const result = artifactizeToolResult({
      sessionId: 'sess-1',
      toolCallId: 'quota-image',
      toolName: 'read_image',
      result: {
        content: [
          { type: 'text', text: 'Viewed frame' },
          { type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' },
        ],
      },
      resolver,
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('ARTIFACT_QUOTA_EXCEEDED');
    expect(fs.existsSync(path.join(sessionPath, 'session-artifacts', 'tool-outputs', 'quota-image-image-1.png'))).toBe(
      false,
    );
    expect(resolver.list('sess-1', 'tool-outputs')).toEqual([]);
    expect(fs.existsSync(path.join(sessionPath, 'session-artifacts', 'tool-outputs', 'quota-image.json'))).toBe(false);
  });
});

it('does not recursively archive an already bounded artifact page', () => {
  const page = {
    content: [{ type: 'text' as const, text: 'Page body with exact next cursor' }],
    details: { next: { offset: 4, column: 1024 } },
  };
  expect(
    artifactizeToolResult({
      sessionId: 'sess',
      toolCallId: 'read-page',
      toolName: 'artifact_read',
      result: page,
      thresholdBytes: 1,
    }),
  ).toBe(page);
});
