import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { asScriptCalls } from '../testing/asScriptCalls';
import { SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';
import { resolveDelegatedArtifactRead } from '../sessions/artifacts/DelegatedArtifactAccess';
import { grantDelegatedArtifactAccess } from '../sessions/artifacts/DelegatedArtifactAccess';
vi.mock('../sessions/store/sessionStores', () => ({}));
vi.mock('../agent-runtime/context/SessionContextJournal', () => ({ sessionContextJournal: {} }));
import { readArtifactPage } from '../testing/readArtifactPage';
import { materializeRecordedGpuRequest } from './RecordedGpuRequest';
import type { ToolExecutionContext } from '../agent-runtime/agent/AgentTool';
import type { SessionContextTurnEntry } from '../agent-runtime/context/SessionContextJournal';

const hash = 'a'.repeat(64);
const uri = 'session://tool-outputs/call.json';
const identity = {
  productSessionId: 'parent',
  contextId: 'native',
  replaySessionId: 'replay',
  captureFileId: 'capture',
};
const operation = 'shader_debug.get_variables';
const context: ToolExecutionContext = {
  sessionId: 'parent',
  projectId: 'p',
  workspaceRoot: '/ws',
  projectRootPath: '/ws',
  agentId: 'general',
};
const entry = (
  args: Record<string, unknown> = { shader_debug_id: 'handle', max_variables: 1 },
): SessionContextTurnEntry => ({
  turnId: 'turn',
  branchId: 'branch',
  executionIdentity: { fingerprint: 'execution' } as SessionContextTurnEntry['executionIdentity'],
  userMessageId: 'user',
  assistantMessageId: 'assistant',
  agentId: 'general',
  controls: { reasoningLevel: 'off', maxContextMode: false, fastModel: false },
  status: 'complete',
  createdAt: 123,
  completedAt: 124,
  messages: [
    {
      role: 'assistant',
      timestamp: 123,
      model: 'test',
      provider: 'test',
      stopReason: 'toolUse',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      content: [{ type: 'toolCall', id: 'call', name: 'gpu', arguments: { operation, args } }],
    },
  ],
});
const envelope = () => ({
  owner: 'parent',
  ownerScope: 'product-session',
  source: { toolName: 'gpu', toolCallId: 'call' },
  hash,
  size: 100,
  mime: 'application/json',
  details: { operation, gpuExecutionIdentity: identity },
  content: [
    {
      type: 'text',
      text: JSON.stringify({
        result: { result_kind: operation, data: { variables: [] } },
        gpuExecutionIdentity: identity,
      }),
    },
  ],
});
const read = vi.fn();
/** The loaded output artifact the resolver hands over, holding this JSON. */
const loaded = (value: unknown) => ({
  uri,
  hash,
  mimeType: 'application/json',
  bytes: Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)),
});
const write = vi.fn();
const readEntries = vi.fn();
const deps = { resolver: { load: read, write }, journal: { readEntries } };
beforeEach(() => {
  vi.clearAllMocks();
  read.mockReturnValue(loaded(envelope()));
  write.mockImplementation((_session, target) => ({ uri: target, hash: 'b'.repeat(64) }));
  readEntries.mockReturnValue([entry()]);
});
describe('recorded GPU requests', () => {
  it('indexes only the anchor operation, deduplicates replayed calls and exposes missing journal turns without declaring native coverage', async () => {
    const first = entry();
    first.messages.push({
      role: 'toolResult',
      toolCallId: 'call',
      toolName: 'gpu',
      isError: false,
      timestamp: 124,
      content: [],
      details: {
        evidenceArtifact: { ref: uri, hash, owner: 'parent', source: { toolName: 'gpu', toolCallId: 'call' } },
      },
    });
    const second = entry({ shader_debug_id: 'second' });
    second.turnId = 'second';
    if (second.messages[0].role === 'assistant' && second.messages[0].content[0].type === 'toolCall')
      second.messages[0].content[0].id = 'second-call';
    second.messages.push({
      role: 'toolResult',
      toolCallId: 'second-call',
      toolName: 'gpu',
      isError: true,
      timestamp: 124,
      content: [],
      details: {
        code: 'GPU_NATIVE_FAILURE',
        ref: 'session://tool-outputs/private.json',
        hash,
        owner: 'other',
        source: { toolName: 'gpu', toolCallId: 'second-call' },
      },
    });
    const other = entry({ api_key: 'private unrelated request' });
    if (other.messages[0].role === 'assistant' && other.messages[0].content[0].type === 'toolCall') {
      other.messages[0].content[0].id = 'other-call';
      other.messages[0].content[0].arguments = { operation: 'shader_debug.finish', args: {} };
    }
    readEntries.mockReturnValue([first, { ...entry(), turnId: 'replayed' }, second, other]);
    const history = {
      readConversationHistory: vi
        .fn()
        .mockReturnValue([{ turnId: 'turn' }, { turnId: 'second' }, { turnId: 'interrupted' }, { turnId: 'active' }]),
    };
    const result = await materializeRecordedGpuRequest(
      { ...context, turnId: 'active' },
      uri,
      hash,
      { ...deps, history },
      true,
    );
    const index = JSON.parse(write.mock.calls[0][2]);
    expect(result.qualification).toBe('recorded-operation-index-only');
    expect(history.readConversationHistory).toHaveBeenCalledWith('parent');
    expect(index.coverage).toEqual({
      requestShape: 'gpu.operation',
      journalEntryCount: 4,
      conversationTurnCount: 4,
      conversationTurnsMissingJournal: ['interrupted'],
      excludedActiveTurnId: 'active',
      anchorRequestPresent: true,
      matchingUniqueToolCallCount: 2,
    });
    expect(index.requests[0]).toMatchObject({
      toolCallId: 'call',
      request: { args: { shader_debug_id: 'handle' } },
      argumentsShape: 'object',
      recordedReturns: [{ isError: false, artifact: { uri, hash } }],
    });
    expect(index.requests[0].sources).toHaveLength(2);
    expect(index.requests[1].recordedReturns).toEqual([{ turnId: 'second', isError: true }]);
    expect(index.warning).toContain('not a complete native execution inventory');
    expect(write.mock.calls[0][2]).not.toContain('private unrelated request');
  });
  it.each([
    'coverage-unavailable',
    'conflict',
    'sensitive',
    'experiment-conflict',
    'operation-conflict',
    'tool-conflict',
  ])('fails closed for an operation index with %s', async (mode) => {
    if (mode === 'conflict') readEntries.mockReturnValue([entry(), entry({ shader_debug_id: 'different' })]);
    if (mode === 'operation-conflict' || mode === 'tool-conflict') {
      const other = entry();
      if (other.messages[0].role === 'assistant' && other.messages[0].content[0].type === 'toolCall') {
        if (mode === 'operation-conflict')
          other.messages[0].content[0].arguments = { operation: 'shader_debug.finish', args: {} };
        else other.messages[0].content[0].name = 'read_file';
      }
      readEntries.mockReturnValue([entry(), other]);
    }
    if (mode === 'sensitive') readEntries.mockReturnValue([entry({ credential: 'private' })]);
    if (mode === 'experiment-conflict') {
      const e = entry();
      if (e.messages[0].role === 'assistant' && e.messages[0].content[0].type === 'toolCall') {
        e.messages[0].content[0].arguments = {
          operation,
          args: { shader_debug_id: 'handle', max_variables: 1 },
          experimentId: 'other-experiment',
        };
      }
      readEntries.mockReturnValue(mode === 'experiment-conflict' ? [entry(), e] : [e]);
    }
    const history =
      mode === 'coverage-unavailable' ? undefined : { readConversationHistory: vi.fn().mockReturnValue([]) };
    await expect(materializeRecordedGpuRequest(context, uri, hash, { ...deps, history }, true)).rejects.toThrow(
      /ARTIFACT_REQUEST_(UNAVAILABLE|CONFLICT)/,
    );
    expect(write).not.toHaveBeenCalled();
  });
  it.each(['missing', 'null', 'array', 'string'])(
    'preserves %s args and failed returns as recorded requests without claiming valid native invocation',
    async (shape) => {
      const e = entry();
      const request = {
        operation,
        ...(shape === 'missing' ? {} : { args: shape === 'null' ? null : shape === 'array' ? [1] : 'invalid' }),
      };
      if (e.messages[0].role === 'assistant' && e.messages[0].content[0].type === 'toolCall')
        e.messages[0].content[0].arguments = request;
      e.messages.push({
        role: 'toolResult',
        toolCallId: 'call',
        toolName: 'gpu',
        isError: true,
        timestamp: 124,
        content: [],
        details: { code: 'TOOL_ARGUMENTS_INVALID' },
      });
      readEntries.mockReturnValue([e]);
      await materializeRecordedGpuRequest(
        context,
        uri,
        hash,
        { ...deps, history: { readConversationHistory: vi.fn().mockReturnValue([]) } },
        true,
      );
      const row = JSON.parse(write.mock.calls[0][2]).requests[0];
      expect(row).toMatchObject({ request, argumentsShape: shape, recordedReturns: [{ isError: true }] });
    },
  );
  it('keeps a real index hash-bound, separate from its anchor and outside any old child grant', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-recorded-index-'));
    try {
      fs.writeFileSync(path.join(root, 'session.json'), '{}');
      const resolver = new SessionArtifactResolver({ resolveSessionPath: (id) => (id === 'parent' ? root : null) });
      const original = JSON.stringify({ encoding: 'json-chunks', chunks: [JSON.stringify(envelope())] });
      const saved = resolver.write('parent', uri, original);
      const indexDeps = {
        resolver,
        journal: { readEntries },
        history: { readConversationHistory: vi.fn().mockReturnValue([]) },
      };
      const index = await materializeRecordedGpuRequest(context, uri, saved.hash, indexDeps, true);
      expect(
        JSON.parse(readArtifactPage(resolver, 'parent', index.uri, { expectedHash: index.hash }).text!).coverage
          .matchingUniqueToolCallCount,
      ).toBe(1);
      expect(readArtifactPage(resolver, 'parent', uri, { expectedHash: saved.hash }).text).toBe(original);
      const release = grantDelegatedArtifactAccess('index-child', 'parent', [uri], [], resolver);
      try {
        expect(() => resolveDelegatedArtifactRead('index-child', index.uri)).toThrow('ARTIFACT_SESSION_DENIED');
        await expect(
          materializeRecordedGpuRequest({ ...context, sessionId: 'index-child' }, uri, saved.hash, indexDeps, true),
        ).rejects.toThrow('ARTIFACT_SESSION_DENIED');
      } finally {
        release();
      }
      await expect(
        materializeRecordedGpuRequest({ ...context, excludeGpuLeaseTools: true }, uri, saved.hash, indexDeps, true),
      ).rejects.toThrow('ARTIFACT_SESSION_DENIED');
      await expect(materializeRecordedGpuRequest(context, uri, '0'.repeat(64), indexDeps, true)).rejects.toThrow(
        'ARTIFACT_HASH_MISMATCH',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('preserves recorded experiment linkage and rejects invalid experiment ids instead of merging them', async () => {
    const e = entry();
    if (e.messages[0].role === 'assistant' && e.messages[0].content[0].type === 'toolCall')
      e.messages[0].content[0].arguments = { operation, args: {}, experimentId: 'experiment' };
    readEntries.mockReturnValue([e]);
    await materializeRecordedGpuRequest(context, uri, hash, deps);
    expect(JSON.parse(write.mock.calls[0][2]).request.experimentId).toBe('experiment');
    if (e.messages[0].role === 'assistant' && e.messages[0].content[0].type === 'toolCall')
      e.messages[0].content[0].arguments = { operation, args: {}, experimentId: 123 };
    await expect(materializeRecordedGpuRequest(context, uri, hash, deps)).rejects.toThrow(
      'ARTIFACT_REQUEST_UNAVAILABLE',
    );
  });
  it('binds real artifact bytes, preserves the original, and requires an explicit grant to read the new witness', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-recorded-request-'));
    try {
      fs.writeFileSync(path.join(root, 'session.json'), '{}');
      const resolver = new SessionArtifactResolver({ resolveSessionPath: (id) => (id === 'parent' ? root : null) });
      const original = JSON.stringify({ encoding: 'json-chunks', chunks: [JSON.stringify(envelope())] });
      const saved = resolver.write('parent', uri, original);
      const witness = await materializeRecordedGpuRequest(context, uri, `sha256:${saved.hash}`, {
        resolver,
        journal: { readEntries },
      });
      expect(readArtifactPage(resolver, 'parent', uri, { expectedHash: saved.hash }).text).toBe(original);
      expect(
        JSON.parse(readArtifactPage(resolver, 'parent', witness.uri, { expectedHash: witness.hash }).text!).request.args
          .shader_debug_id,
      ).toBe('handle');
      await expect(
        materializeRecordedGpuRequest(context, uri, '0'.repeat(64), { resolver, journal: { readEntries } }),
      ).rejects.toThrow('ARTIFACT_HASH_MISMATCH');
      const releaseOriginal = grantDelegatedArtifactAccess('audit-child', 'parent', [uri], [], resolver);
      try {
        expect(() => resolveDelegatedArtifactRead('audit-child', witness.uri)).toThrow('ARTIFACT_SESSION_DENIED');
      } finally {
        releaseOriginal();
      }
      const releaseWitness = grantDelegatedArtifactAccess('audit-child', 'parent', [witness.uri], [], resolver);
      try {
        const scope = resolveDelegatedArtifactRead('audit-child', witness.uri);
        expect(
          readArtifactPage(resolver, scope.sessionId, witness.uri, { expectedHash: scope.expectedHash }).hash,
        ).toBe(witness.hash);
        await expect(
          materializeRecordedGpuRequest({ ...context, sessionId: 'audit-child' }, uri, saved.hash, {
            resolver,
            journal: { readEntries },
          }),
        ).rejects.toThrow('ARTIFACT_SESSION_DENIED');
      } finally {
        releaseWitness();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('writes separate qualified provenance without changing the native result, preserving exact args and source identity', async () => {
    const result = await materializeRecordedGpuRequest(context, uri, hash, deps);
    expect(read).toHaveBeenCalledWith('parent', uri, expect.objectContaining({ expectedHash: hash }));
    expect(result.qualification).toBe('recorded-model-request-only');
    const witness = JSON.parse(write.mock.calls[0][2]);
    expect(witness).toMatchObject({
      request: { operation, args: { shader_debug_id: 'handle', max_variables: 1 } },
      outcome: { uri, hash, gpuExecutionIdentity: identity },
      sources: [{ turnId: 'turn', branchId: 'branch', messageTimestamp: 123, executionFingerprint: 'execution' }],
    });
    expect(write.mock.calls[0][1]).not.toBe(uri);
    expect(witness.warning).toContain('Not native execution');
  });
  it('attests and indexes a request a script made exactly like a direct one', async () => {
    const direct = entry();
    direct.messages.push({
      role: 'toolResult',
      toolCallId: 'call',
      toolName: 'gpu',
      isError: false,
      timestamp: 123,
      content: [],
      details: {
        evidenceArtifact: { ref: uri, hash, owner: 'parent', source: { toolName: 'gpu', toolCallId: 'call' } },
      },
    });
    const nested = { ...direct, messages: asScriptCalls(direct.messages) as SessionContextTurnEntry['messages'] };
    const history = { readConversationHistory: vi.fn().mockReturnValue([]) };
    const written = async (recorded: SessionContextTurnEntry, index: boolean) => {
      readEntries.mockReturnValue([recorded]);
      write.mockClear();
      await materializeRecordedGpuRequest(context, uri, hash, { ...deps, history }, index);
      return JSON.parse(write.mock.calls[0][2]);
    };
    expect(await written(nested, false)).toEqual(await written(direct, false));
    const index = await written(nested, true);
    expect(index).toEqual(await written(direct, true));
    expect(index.requests[0].recordedReturns).toEqual([{ turnId: 'turn', isError: false, artifact: { uri, hash } }]);
  });

  it('reads a chunked envelope once and deduplicates replayed identical requests without losing their sources', async () => {
    read.mockReturnValue(loaded({ encoding: 'json-chunks', chunks: [JSON.stringify(envelope())] }));
    readEntries.mockReturnValue([entry(), { ...entry(), turnId: 'later-turn' }]);
    await materializeRecordedGpuRequest(context, uri, hash, deps);
    expect(read.mock.calls).toEqual([['parent', uri, { expectedHash: hash }]]);
    expect(JSON.parse(write.mock.calls[0][2]).sources).toHaveLength(2);
  });
  it('does not reconstruct an uncommitted request, but can attest it after the journal contains it', async () => {
    readEntries.mockReturnValueOnce([]).mockReturnValueOnce([entry()]);
    await expect(materializeRecordedGpuRequest(context, uri, hash, deps)).rejects.toThrow(
      'active-turn requests are not committed until the turn ends',
    );
    expect(write).not.toHaveBeenCalled();
    expect((await materializeRecordedGpuRequest(context, uri, hash, deps)).qualification).toBe(
      'recorded-model-request-only',
    );
  });
  it.each(['missing', 'conflict', 'operation', 'sensitive', 'owner', 'non-native', 'invalid-json', 'not-json'])(
    'rejects %s without publishing a witness',
    async (mode) => {
      if (mode === 'missing') readEntries.mockReturnValue([]);
      if (mode === 'conflict') readEntries.mockReturnValue([entry(), entry({ shader_debug_id: 'different' })]);
      if (mode === 'operation') {
        const e = entry();
        const c = e.messages[0];
        if (c.role === 'assistant' && c.content[0].type === 'toolCall')
          c.content[0].arguments = { operation: 'shader_debug.finish', args: {} };
        readEntries.mockReturnValue([e]);
      }
      if (mode === 'sensitive') readEntries.mockReturnValue([entry({ nested: { api_key: 'never disclose' } })]);
      if (mode === 'owner') read.mockReturnValue(loaded({ ...envelope(), owner: 'other' }));
      if (mode === 'non-native')
        read.mockReturnValue(loaded({ ...envelope(), details: { operation: 'shell.command' } }));
      if (mode === 'invalid-json') read.mockReturnValue(loaded('{'));
      if (mode === 'not-json') read.mockReturnValue({ ...loaded('text'), mimeType: 'text/plain' });
      await expect(materializeRecordedGpuRequest(context, uri, hash, deps)).rejects.toThrow(
        /ARTIFACT_REQUEST_(UNAVAILABLE|CONFLICT)/,
      );
      expect(write).not.toHaveBeenCalled();
    },
  );
  it('propagates hash mismatch and rejects unbound lookup before journal access', async () => {
    await expect(materializeRecordedGpuRequest(context, uri, undefined, deps)).rejects.toThrow(
      'ARTIFACT_HASH_REQUIRED',
    );
    read.mockImplementation(() => {
      throw new Error('ARTIFACT_HASH_MISMATCH');
    });
    await expect(materializeRecordedGpuRequest(context, uri, hash, deps)).rejects.toThrow('ARTIFACT_HASH_MISMATCH');
    expect(readEntries).not.toHaveBeenCalled();
  });
  it('denies a read-only ceiling and all children including a General child with an exact output grant', async () => {
    await expect(
      materializeRecordedGpuRequest({ ...context, accessCeiling: 'read-only' }, uri, hash, deps),
    ).rejects.toThrow('ARTIFACT_SESSION_DENIED');
    const release = grantDelegatedArtifactAccess('child', 'parent', [uri], [], { loadSync: () => ({ hash }) as never });
    try {
      await expect(materializeRecordedGpuRequest({ ...context, sessionId: 'child' }, uri, hash, deps)).rejects.toThrow(
        'ARTIFACT_SESSION_DENIED',
      );
    } finally {
      release();
    }
    expect(readEntries).not.toHaveBeenCalled();
  });
  it('does not reinterpret an earlier shell request as a direct GPU call', async () => {
    const prior = entry();
    const message = prior.messages[0];
    if (message.role !== 'assistant' || message.content[0].type !== 'toolCall') throw new Error('Missing call');
    const call = message.content[0];
    call.name = 'shell';
    call.arguments = { gpu: call.arguments };
    readEntries.mockReturnValue([prior]);
    await expect(materializeRecordedGpuRequest(context, uri, hash, deps)).rejects.toThrow(
      'ARTIFACT_REQUEST_UNAVAILABLE',
    );
    expect(write).not.toHaveBeenCalled();
  });
  it('rejects an unrelated tool without treating its artifact as GPU evidence', async () => {
    read.mockReturnValue(loaded({ ...envelope(), source: { toolName: 'read_file', toolCallId: 'call' } }));
    await expect(materializeRecordedGpuRequest(context, uri, hash, deps)).rejects.toThrow(
      /invocation field already holds/,
    );
    expect(readEntries).not.toHaveBeenCalled();
  });
});
