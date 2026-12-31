import { beforeEach, describe, expect, it, vi } from 'vitest';

const { read, recordedRequest, decodeImage, archivedMessage } = vi.hoisted(() => ({
  read: vi.fn(),
  recordedRequest: vi.fn(),
  decodeImage: vi.fn(),
  archivedMessage: vi.fn(),
}));
vi.mock('./archivedJournalMessage', () => ({ readArchivedJournalMessage: archivedMessage }));
vi.mock('electron', () => ({ nativeImage: { createFromBuffer: decodeImage } }));
vi.mock('../../../gpu-tool/RecordedGpuRequest', () => ({ materializeRecordedGpuRequest: recordedRequest }));

// A page read is the checked load and then the page over it; `read` stands for both, asked of the loaded artifact.
vi.mock('../../../sessions/artifacts/SessionArtifactResolver', () => ({
  sessionArtifactResolver: {
    load: async (sessionId: string, uri: string, options: object) => ({ sessionId, uri, ...options }),
  },
}));
vi.mock('../../../sessions/artifacts/sessionArtifactPage', () => ({
  artifactPage: (loaded: { sessionId: string; uri: string; expectedHash?: string }, options: object) =>
    read(loaded.sessionId, loaded.uri, { ...options, expectedHash: loaded.expectedHash }),
}));

import { SessionArtifactError } from '../../../sessions/artifacts/sessionArtifactContract';
import {
  delegatedContentReads,
  grantDelegatedArtifactAccess,
} from '../../../sessions/artifacts/DelegatedArtifactAccess';
import { toolToDefinition } from '../../agent/AgentTool';
import { toolValidator } from '../../core/ToolValidator';
import { artifactReadTool } from './ArtifactReadTool';

describe('ArtifactReadTool', () => {
  beforeEach(() => {
    read.mockReset();
    recordedRequest.mockReset();
  });
  it('keeps decoded text search inside the same delegated URI/hash and exposes its separate provenance', async () => {
    const uri = 'session://tool-outputs/text.json';
    const hash = 'd'.repeat(64);
    const textView = { pointer: '/source', sha256: 'e'.repeat(64), bytes: 100, layers: [] };
    read.mockReturnValue({
      uri,
      mimeType: 'application/json',
      hash,
      bytes: 200,
      text: '{"matches":[]}',
      truncated: false,
      textView,
      search: { query: 'needle', totalMatches: 0, returnedMatches: 0 },
    });
    const release = grantDelegatedArtifactAccess('child-text', 'parent-text', [uri], [], { loadSync: read });
    read.mockClear();
    const context = { workspaceRoot: 'D:/ws', projectRootPath: 'D:/ws', projectId: 'p', sessionId: 'child-text' };
    try {
      const result = await artifactReadTool.execute(
        'search',
        { uri, textPointer: '/source', search: 'needle' },
        undefined,
        undefined,
        context,
      );
      expect(read).toHaveBeenCalledWith(
        'parent-text',
        uri,
        expect.objectContaining({
          expectedHash: hash,
          textPointer: '/source',
          search: 'needle',
          decodeJson: true,
        }),
      );
      expect(result.details).toMatchObject({ hash, textView, search: { totalMatches: 0 } });
      expect(delegatedContentReads('child-text')).toEqual([]);
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining(`utf8-sha256=${textView.sha256}`) });
      expect(recordedRequest).not.toHaveBeenCalled();
      read.mockClear();
      const automatic = await artifactReadTool.execute(
        'automatic',
        { uri, expectedHash: hash, search: 'needle' },
        undefined,
        undefined,
        context,
      );
      expect(read).toHaveBeenCalledWith(
        'parent-text',
        uri,
        expect.objectContaining({ expectedHash: hash, search: 'needle' }),
      );
      expect(read.mock.calls[0][2]).not.toHaveProperty('textPointer');
      expect(automatic.details).toMatchObject({ hash, textView });
      expect(automatic.content[0]).toMatchObject({ text: expect.stringContaining(`utf8-sha256=${textView.sha256}`) });
      read.mockClear();
      const denied = await artifactReadTool.execute(
        'denied',
        { uri: 'session://tool-outputs/private.json', textPointer: '/source', search: 'needle' },
        undefined,
        undefined,
        context,
      );
      expect(denied.isError).toBe(true);
      expect(denied.content[0]).toMatchObject({ text: expect.stringContaining('ARTIFACT_SESSION_DENIED') });
      expect(read).not.toHaveBeenCalled();
      const changed = await artifactReadTool.execute(
        'copied-hash',
        { uri, expectedHash: '0'.repeat(64), textPointer: '/source', search: 'needle' },
        undefined,
        undefined,
        context,
      );
      expect(changed.isError).toBe(true);
      expect(changed.content[0]).toMatchObject({ text: expect.stringContaining('ARTIFACT_HASH_MISMATCH') });
      expect(read).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });
  it('forwards the explicit same-operation index and rejects mixed lookup modes before reading', async () => {
    const context = {
      workspaceRoot: 'D:/ws',
      projectRootPath: 'D:/ws',
      projectId: 'p',
      sessionId: 'root',
      agentId: 'general',
    };
    const uri = 'session://tool-outputs/native.json';
    read.mockReturnValue({
      uri,
      hash: 'a'.repeat(64),
      mimeType: 'application/json',
      bytes: 2,
      text: '{}',
      truncated: false,
    });
    recordedRequest.mockReturnValue({
      uri: 'session://tool-outputs/index.json',
      hash: 'b'.repeat(64),
      qualification: 'recorded-operation-index-only',
    });
    const result = await artifactReadTool.execute(
      'index',
      { uri, expectedHash: 'a'.repeat(64), includeRecordedOperationIndex: true },
      undefined,
      undefined,
      context,
    );
    expect(recordedRequest).toHaveBeenCalledWith(context, uri, 'a'.repeat(64), undefined, true);
    expect(result.details).toMatchObject({ recordedRequest: { qualification: 'recorded-operation-index-only' } });
    read.mockClear();
    recordedRequest.mockClear();
    const mixed = await artifactReadTool.execute(
      'mixed',
      { uri, includeRecordedRequest: true, includeRecordedOperationIndex: true },
      undefined,
      undefined,
      context,
    );
    expect(mixed.isError).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(recordedRequest).not.toHaveBeenCalled();
  });
  it('materializes an explicitly requested journal witness separately while ordinary reads remain unchanged', async () => {
    const context = {
      workspaceRoot: 'D:/ws',
      projectRootPath: 'D:/ws',
      projectId: 'p',
      sessionId: 'root',
      agentId: 'general',
    };
    const uri = 'session://tool-outputs/native.json';
    read.mockReturnValue({
      uri,
      hash: 'a'.repeat(64),
      mimeType: 'application/json',
      bytes: 2,
      text: '{}',
      truncated: false,
    });
    const witness = {
      uri: 'session://tool-outputs/request.json',
      hash: 'b'.repeat(64),
      qualification: 'recorded-model-request-only',
    };
    recordedRequest.mockReturnValue(witness);
    await artifactReadTool.execute('ordinary', { uri }, undefined, undefined, context);
    expect(recordedRequest).not.toHaveBeenCalled();
    const result = await artifactReadTool.execute(
      'lookup',
      { uri, expectedHash: 'a'.repeat(64), includeRecordedRequest: true },
      undefined,
      undefined,
      context,
    );
    expect(recordedRequest).toHaveBeenCalledWith(context, uri, 'a'.repeat(64));
    expect(result.details).toMatchObject({ recordedRequest: witness });
    expect(result.content[1]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('not native execution proof'),
    });
    recordedRequest.mockImplementation(() => {
      throw new SessionArtifactError('ARTIFACT_REQUEST_CONFLICT');
    });
    const denied = await artifactReadTool.execute(
      'conflict',
      { uri, expectedHash: 'a'.repeat(64), includeRecordedRequest: true },
      undefined,
      undefined,
      context,
    );
    expect(denied.isError).toBe(true);
    expect(denied.content[0]).toMatchObject({ text: expect.stringContaining('ARTIFACT_REQUEST_CONFLICT') });
  });
  it('keeps a JSON read inside the child exact-reference grant and its frozen hash', async () => {
    const uri = 'session://tool-outputs/data.json';
    const hash = 'b'.repeat(64);
    read.mockReturnValue({
      uri,
      mimeType: 'application/json',
      hash,
      bytes: 2,
      text: '{}',
      truncated: false,
      offset: 1,
      limit: 1,
    });
    const release = grantDelegatedArtifactAccess('child-inspect', 'parent-inspect', [uri], [], { loadSync: read });
    read.mockClear();
    const context = { workspaceRoot: 'D:/ws', projectRootPath: 'D:/ws', projectId: 'p', sessionId: 'child-inspect' };
    try {
      const allowed = await artifactReadTool.execute('allowed', { uri }, undefined, undefined, context);
      expect(allowed.isError).not.toBe(true);
      expect(read).toHaveBeenCalledWith(
        'parent-inspect',
        uri,
        expect.objectContaining({ expectedHash: hash, decodeJson: true }),
      );
      const denied = await artifactReadTool.execute(
        'ungranted',
        { uri: 'session://tool-outputs/private.json' },
        undefined,
        undefined,
        context,
      );
      expect(denied.isError).toBe(true);
      const changedHash = await artifactReadTool.execute(
        'changed',
        { uri, expectedHash: 'c'.repeat(64) },
        undefined,
        undefined,
        context,
      );
      expect(changedHash.isError).toBe(true);
      expect(changedHash.content[0]).toMatchObject({ text: expect.stringContaining(`pins sha256 ${hash}`) });
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  });

  it('forwards the pointer with decoding after scope resolution and labels the selected text separately from the body', async () => {
    const textView = { pointer: '/payload', sha256: 'e'.repeat(64), bytes: 9, layers: [] };
    read.mockReturnValue({
      uri: 'session://tool-outputs/data.json',
      mimeType: 'application/json',
      hash: 'a'.repeat(64),
      bytes: 1000,
      text: '{',
      truncated: true,
      offset: 1,
      limit: 1,
      textView,
    });
    const result = await artifactReadTool.execute(
      'pointer',
      { uri: 'session://tool-outputs/data.json', limit: 1, textPointer: '/payload' },
      undefined,
      undefined,
      { workspaceRoot: 'D:/ws', projectRootPath: 'D:/ws', projectId: 'p', sessionId: 'sess-1' },
    );
    expect(read).toHaveBeenLastCalledWith(
      'sess-1',
      'session://tool-outputs/data.json',
      expect.objectContaining({ decodeJson: true, textPointer: '/payload' }),
    );
    expect(result.details).toMatchObject({ truncated: true, textView });
    expect(result.content[1]).toMatchObject({ type: 'text', text: expect.stringContaining(textView.sha256) });
  });

  it('takes a dozen literals in one call and reports each, the zero-match ones included', async () => {
    const uri = 'session://tool-outputs/disassembly.json';
    const hash = 'b'.repeat(64);
    const literals = Array.from({ length: 12 }, (_, index) => `OpMemberName %12 ${index}`);
    read.mockImplementation(() => ({
      uri,
      mimeType: 'application/json',
      hash,
      bytes: 10,
      text: '',
      truncated: false,
      searchGroups: literals.map((query, index) => ({
        query,
        totalMatches: index % 2,
        matches: index % 2 ? [{ line: 1, column: 0, excerpt: query, excerptColumn: 0 }] : [],
      })),
      multilineFields: [{ pointer: '/content/0/text/result/data/disassembly', queries: [literals[1]] }],
    }));
    const release = grantDelegatedArtifactAccess('child-dozen', 'parent-dozen', [uri], [], {
      loadSync: () => ({ hash }) as never,
    });
    const context = { workspaceRoot: 'D:/ws', projectRootPath: 'D:/ws', projectId: 'p', sessionId: 'child-dozen' };
    try {
      expect(() => toolValidator.validate(toolToDefinition(artifactReadTool), { uri, search: literals })).not.toThrow();
      const result = await artifactReadTool.execute('dozen', { uri, search: literals }, undefined, undefined, context);
      expect(result.isError).not.toBe(true);
      expect(read.mock.calls[0][2]).toMatchObject({ search: literals });
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining('literal-search 12 literals') });
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining(`0 matches: "OpMemberName %12 0" in ${uri}`),
      });
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining(
          'inside the multi-line string at /content/0/text/result/data/disassembly, shown here as one escaped line: search with textPointer "/content/0/text/result/data/disassembly"',
        ),
      });
    } finally {
      release();
    }
  });

  it('searches several literals over granted refs in one call and records only the files that matched', async () => {
    const granted = 'session://tool-outputs/one.json';
    const second = 'session://tool-outputs/two.json';
    const hash = 'a'.repeat(64);
    const group = (query: string, totalMatches: number) => ({
      query,
      totalMatches,
      matches: totalMatches ? [{ line: 1, column: 0, excerpt: query, excerptColumn: 0 }] : [],
    });
    read.mockImplementation((_session, uri: string) => ({
      uri,
      mimeType: 'application/json',
      hash,
      bytes: 10,
      text: '',
      truncated: false,
      searchGroups: uri === granted ? [group('0.828125', 1), group('zzz', 0)] : [group('0.828125', 0), group('zzz', 0)],
    }));
    const release = grantDelegatedArtifactAccess('child-multi', 'parent-multi', [granted, second], [], {
      loadSync: () => ({ hash }) as never,
    });
    const context = { workspaceRoot: 'D:/ws', projectRootPath: 'D:/ws', projectId: 'p', sessionId: 'child-multi' };
    try {
      const result = await artifactReadTool.execute(
        'multi',
        { uri: granted, refs: [second], search: ['0.828125', 'zzz'] },
        undefined,
        undefined,
        context,
      );
      expect(result.isError).not.toBe(true);
      expect(read).toHaveBeenCalledTimes(2);
      expect(read.mock.calls[1][2]).toMatchObject({ search: ['0.828125', 'zzz'], expectedHash: hash });
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining(`0 matches: "0.828125" in ${second}`),
      });
      expect(delegatedContentReads('child-multi')).toEqual([{ uri: granted, hash }]);
      read.mockClear();
      const denied = await artifactReadTool.execute(
        'ungranted-ref',
        { uri: granted, refs: ['session://tool-outputs/private.json'], search: 'zzz' },
        undefined,
        undefined,
        context,
      );
      expect(denied.isError).toBe(true);
      expect(denied.content[0]).toMatchObject({ text: expect.stringContaining('ARTIFACT_SESSION_DENIED') });
      expect(denied.content[0]).toMatchObject({ text: expect.stringContaining('private.json') });
    } finally {
      release();
    }
  });

  it('rejects refs without search or beside another read mode before reading', async () => {
    const context = { workspaceRoot: 'D:/ws', projectRootPath: 'D:/ws', projectId: 'p', sessionId: 'root' };
    const uri = 'session://tool-outputs/a.json';
    const refs = ['session://tool-outputs/b.json'];
    for (const params of [
      { uri, refs },
      { uri, refs, search: 'x', textPointer: '/a' },
      { uri, refs, search: 'x', offset: 5 },
      { uri, search: ['x', 'y'], column: 1 },
    ]) {
      const result = await artifactReadTool.execute('bad', params, undefined, undefined, context);
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining('ARTIFACT_REQUEST_UNAVAILABLE') });
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('reads one original journal message of a checkpoint by #N and takes no other selector with it', async () => {
    const uri = 'session://tool-outputs/compaction-authority/abc123.json';
    const hash = 'f'.repeat(64);
    const context = { workspaceRoot: 'D:/ws', projectRootPath: 'D:/ws', projectId: 'p', sessionId: 'root' };
    archivedMessage.mockReturnValue({
      index: 7,
      total: 40,
      truncated: false,
      message: { role: 'toolResult', toolName: 'turn_complete', content: [{ type: 'text', text: 'not accepted' }] },
    });
    const result = await artifactReadTool.execute(
      'journal',
      { uri, expectedHash: hash, journalMessage: 7 },
      undefined,
      undefined,
      context,
    );
    expect(archivedMessage).toHaveBeenCalledWith('root', uri, hash, 7);
    expect(result.isError).toBeUndefined();
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('journalMessage #7 of 40') });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('not accepted') });

    const mixed = await artifactReadTool.execute(
      'journal-mixed',
      { uri, expectedHash: hash, journalMessage: 7, search: 'accepted' },
      undefined,
      undefined,
      context,
    );
    expect(mixed.isError).toBe(true);
    expect(archivedMessage).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });
  it('fail-closes without an active owning session', async () => {
    const result = await artifactReadTool.execute(
      'c1',
      { uri: 'session://tool-outputs/a.json' },
      undefined,
      undefined,
      { workspaceRoot: 'D:/ws', projectRootPath: 'D:/ws', projectId: null, sessionId: null },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('ARTIFACT_SESSION_DENIED'),
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('reads through the resolver for the owning session', async () => {
    read.mockReturnValue({
      uri: 'session://tool-outputs/a.json',
      mimeType: 'application/json',
      hash: 'abc123',
      bytes: 11,
      text: '{"ok":true}',
      truncated: false,
      offset: 1,
      limit: 2000,
      totalLines: 1,
      owner: 'sess-1',
      source: { toolName: 'grep', toolCallId: 'tc-big' },
    });
    const result = await artifactReadTool.execute(
      'c2',
      { uri: 'session://tool-outputs/a.json', expectedHash: 'abc123' },
      undefined,
      undefined,
      { workspaceRoot: 'D:/ws', projectRootPath: 'D:/ws', projectId: 'p', sessionId: 'sess-1' },
    );
    expect(result.isError).not.toBe(true);
    expect(read).toHaveBeenCalledWith('sess-1', 'session://tool-outputs/a.json', {
      offset: undefined,
      column: undefined,
      maxBytes: 16384,
      limit: undefined,
      expectedHash: 'abc123',
      decodeJson: true,
    });
    expect(result.details).toMatchObject({
      uri: 'session://tool-outputs/a.json',
      hash: 'abc123',
      bytes: 11,
      mimeType: 'application/json',
      owner: 'sess-1',
      source: { toolName: 'grep', toolCallId: 'tc-big' },
    });
  });

  it('surfaces resolver error codes', async () => {
    read.mockImplementation(() => {
      throw new SessionArtifactError('ARTIFACT_PATH_ESCAPE', 'no');
    });
    const result = await artifactReadTool.execute(
      'c3',
      { uri: 'session://tool-outputs/../x.json' },
      undefined,
      undefined,
      { workspaceRoot: 'D:/ws', projectRootPath: 'D:/ws', projectId: null, sessionId: 'sess-1' },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('ARTIFACT_PATH_ESCAPE'),
    });
  });
  it('returns native image evidence with its hash and rejects text-only routes', async () => {
    read.mockImplementation((_session, _uri, options) => ({
      uri: 'session://tool-outputs/before.png',
      mimeType: 'image/png',
      hash: 'abc123',
      bytes: 3,
      offset: 1,
      limit: 2000,
      truncated: false,
      ...(options.includeImageData ? { imageData: 'YWJj' } : {}),
    }));
    const context = { workspaceRoot: 'D:/ws', projectRootPath: 'D:/ws', projectId: null, sessionId: 'sess-1' };
    const result = await artifactReadTool.execute(
      'visual',
      { uri: 'session://tool-outputs/before.png', expectedHash: 'abc123' },
      undefined,
      undefined,
      { ...context, visionInputMode: 'native' },
    );
    expect(result.content).toEqual([
      { type: 'text', text: expect.stringContaining('sha256=abc123') },
      { type: 'image', data: 'YWJj', mimeType: 'image/png' },
    ]);
    expect(read).toHaveBeenLastCalledWith(
      'sess-1',
      'session://tool-outputs/before.png',
      expect.objectContaining({ expectedHash: 'abc123', includeImageData: true }),
    );
    const denied = await artifactReadTool.execute(
      'text',
      { uri: 'session://tool-outputs/before.png' },
      undefined,
      undefined,
      { ...context, visionInputMode: 'disabled' },
    );
    expect(denied.isError).toBe(true);
    expect(denied.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('VISION_INPUT_UNSUPPORTED'),
    });
  });

  it('crops a granted image to a source-pixel region and keeps the artifact hash as the source identity', async () => {
    const uri = 'session://tool-outputs/frame.png';
    const cropPng = Buffer.from('crop');
    const crop = vi.fn(() => ({
      isEmpty: () => false,
      getSize: () => ({ width: 1, height: 1 }),
      toPNG: () => cropPng,
    }));
    decodeImage.mockReturnValue({ isEmpty: () => false, getSize: () => ({ width: 2, height: 2 }), crop });
    read.mockImplementation((_session, readUri: string, options: { includeImageData?: boolean }) => ({
      uri: readUri,
      mimeType: readUri.endsWith('.png') ? 'image/png' : 'text/plain',
      hash: 'f'.repeat(64),
      bytes: 3,
      offset: 1,
      limit: 2000,
      truncated: false,
      ...(options.includeImageData && readUri.endsWith('.png') ? { imageData: 'YWJj' } : { text: 'notes' }),
    }));
    const release = grantDelegatedArtifactAccess(
      'pixel-child',
      'pixel-parent',
      [uri, 'session://tool-outputs/notes.txt'],
      [],
      {
        loadSync: () => ({ hash: 'f'.repeat(64) }) as never,
      },
    );
    try {
      const region = { x: 1, y: 0, width: 1, height: 1 };
      const context = {
        workspaceRoot: 'D:/ws',
        projectRootPath: 'D:/ws',
        projectId: null,
        sessionId: 'pixel-child',
        visionInputMode: 'native' as const,
      };
      const result = await artifactReadTool.execute('region', { uri, region }, undefined, undefined, context);
      expect(crop).toHaveBeenCalledWith(region);
      expect(result.content).toEqual([
        { type: 'text', text: expect.stringMatching(/sha256=f{64}.*source size=2x2 · region=\{"x":1/u) },
        { type: 'image', data: cropPng.toString('base64'), mimeType: 'image/png' },
      ]);
      expect(result.details).toMatchObject({ hash: 'f'.repeat(64), region: { width: 2, height: 2, region } });
      expect(delegatedContentReads('pixel-child')).toEqual([{ uri, hash: 'f'.repeat(64) }]);
      const text = await artifactReadTool.execute(
        'text-region',
        { uri: 'session://tool-outputs/notes.txt', region },
        undefined,
        undefined,
        context,
      );
      expect(text.content[0]).toMatchObject({ text: expect.stringMatching(/^IMAGE_REGION_INVALID: /u) });
    } finally {
      release();
    }
  });
});
