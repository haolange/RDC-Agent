import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  hook: vi.fn(),
  save: vi.fn(),
  verify: vi.fn(),
  state: vi.fn(),
  generate: vi.fn(),
  assemble: vi.fn(),
  serialize: vi.fn(),
  message: vi.fn(),
  write: vi.fn(),
  read: vi.fn(),
  list: vi.fn(),
  resolve: vi.fn(),
  journal: vi.fn(),
  archive: vi.fn(),
  project: vi.fn(),
}));
vi.mock('../../hooks/runtimeHookDispatch', () => ({ dispatchRuntimeHooks: mocks.hook }));
vi.mock('../../sessions/store/sessionStores', () => ({
  sessionRecordStore: { readSession: () => ({ projectId: 'project' }) },
  sessionContextStore: { readSessionContextJournal: mocks.journal },
}));
vi.mock('../../settings/settings-core/projectRegistryLookup', () => ({
  lookupProjectById: () => ({ rootPath: 'project-root' }),
}));
vi.mock('./CompactionAuthoritySource', () => ({
  saveCompactionAuthoritySource: mocks.save,
  verifyCompactionAuthoritySource: mocks.verify,
  readCompactionAuthorityState: mocks.state,
  readCompactionAuthorityJournal: mocks.archive,
  projectCompactionJournalMessages: mocks.project,
}));
vi.mock('./CompactionHandoffService', () => ({ generateCompactionSections: mocks.generate }));
vi.mock('./StructuredHandoffBuilder', () => ({
  serializeHandoffSourceTranscript: mocks.serialize,
  assembleDerivedContextView: mocks.assemble,
  createStructuredHandoffMessage: mocks.message,
}));
vi.mock('../../sessions/artifacts/DelegatedArtifactAccess', () => ({
  delegatedArtifactOwner: () => 'owner',
  grantDelegatedOutput: vi.fn(),
}));
vi.mock('../../sessions/artifacts/SessionArtifactResolver', () => ({
  sessionArtifactResolver: { write: mocks.write, read: mocks.read, list: mocks.list, resolve: mocks.resolve },
}));
import { hashScopedResource } from '../../runtime/ScopedResourceResolver';
import { createExecutionContextWindow } from './ExecutionContextWindow';
import type { AgentMessage, AssistantMessage } from '../core/types';
const messages: AgentMessage[] = Array.from({ length: 12 }, (_, i) => ({
  role: 'user',
  content: `source ${i}: ` + 'x'.repeat(100),
  timestamp: i,
}));
/** A built RequestPlan always names the execution identity it runs under. */
const ROUTE_IDENTITY = {
  providerId: 'provider',
  effectiveModelId: 'model',
  modelSnapshotId: 'snapshot-a',
  routeRevision: 'route-a',
  catalogRevision: 'catalog-a',
  fingerprint: 'provider-snapshot-a-route-a',
};
const ROUTE_PLAN = { executionIdentity: ROUTE_IDENTITY } as never;
const create = (
  providerId = 'provider',
  snapshotId = 'snapshot-a',
  routeRevision = 'route-a',
  catalogRevision = 'catalog-a',
  identityPatch: Record<string, unknown> = {},
) =>
  createExecutionContextWindow({
    sessionId: 'child',
    provider: { id: providerId } as never,
    model: { modelId: 'model' } as never,
    plan: {
      executionIdentity: {
        providerId,
        effectiveModelId: 'model',
        modelSnapshotId: snapshotId,
        routeRevision,
        catalogRevision,
        fingerprint: `${providerId}-${snapshotId}-${routeRevision}`,
        ...identityPatch,
      },
    } as never,
    credentialHandle: 'opaque',
    tokenLimit: 650,
    estimate: (values) => values.reduce((n, value) => n + JSON.stringify(value.content).length, 0),
  });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.hook.mockResolvedValue(true);
  mocks.state.mockResolvedValue('authority');
  mocks.save.mockResolvedValue({
    uri: 'session://tool-outputs/source.json',
    hash: 'source-hash',
    context: '{}',
    stateHash: hashScopedResource('authority'),
    tasks: [],
    artifactRefs: [],
  });
  mocks.generate.mockResolvedValue({
    objective: 'goal',
    constraints: [],
    progress: { done: [], inProgress: [], blocked: [] },
    decisions: [],
    failedAttempts: [],
    nextSteps: [],
    criticalContext: [],
    usage: { inputTokens: 500, outputTokens: 30 },
  });
  mocks.assemble.mockReturnValue({});
  mocks.serialize.mockReturnValue('originals');
  mocks.message.mockReturnValue({ role: 'user', content: 'retained state', timestamp: 1 });
  mocks.write.mockReturnValue({ hash: 'window-hash' });
  mocks.list.mockReturnValue([]);
  // No receipted tool image exists unless a test writes one.
  mocks.resolve.mockReturnValue({ absolutePath: path.join(os.tmpdir(), 'rdc-absent-artifact') });
  mocks.journal.mockReturnValue([]);
  mocks.archive.mockReturnValue([]);
  mocks.project.mockImplementation((_session: string, values: AgentMessage[]) => values);
});
it('collects route identities without retaining journal message payloads', async () => {
  mocks.journal.mockImplementation((_session, select) => {
    expect(typeof select).toBe('function');
    expect(
      select({
        executionIdentity: { fingerprint: 'old-route' },
        get messages() {
          throw new Error('Route lookup must not access message payloads');
        },
      }),
    ).toBe(false);
    return [];
  });
  await create().prepare([{ role: 'user', content: 'small input', timestamp: 1 }]);
  expect(mocks.journal).toHaveBeenCalledTimes(1);
});
it('starts an isolated delegated execution without reading a nonexistent child journal or parent window', async () => {
  mocks.journal.mockImplementation(() => {
    throw new Error('Session not found for context journal');
  });
  mocks.list.mockReturnValue(['session://tool-outputs/parent-window-state.json']);
  const window = createExecutionContextWindow({
    sessionId: 'owner::subagent::execution-1',
    provider: { id: 'provider' } as never,
    model: { modelId: 'model' } as never,
    plan: {
      executionIdentity: {
        providerId: 'provider',
        effectiveModelId: 'model',
        modelSnapshotId: 'snapshot-a',
        routeRevision: 'route-a',
        fingerprint: 'provider-snapshot-a-route-a',
      },
    } as never,
    credentialHandle: 'opaque',
    tokenLimit: 650,
    estimate: (values) => values.reduce((n, value) => n + JSON.stringify(value.content).length, 0),
  });
  const result = await window.prepare([{ role: 'user', content: 'isolated input', timestamp: 1 }]);
  expect(result.messages).toEqual([{ role: 'user', content: 'isolated input', timestamp: 1 }]);
  expect(mocks.journal).not.toHaveBeenCalled();
  expect(mocks.list).not.toHaveBeenCalled();
});
it('keeps large retained vision bytes in verified sidecars and restores the exact image across executions', async () => {
  const actual = await vi.importActual<typeof import('./CompactionAuthoritySource')>('./CompactionAuthoritySource');
  mocks.project.mockImplementation(actual.projectCompactionJournalMessages);
  const data = Buffer.alloc(2_639_085, 7).toString('base64');
  const input = structuredClone(messages);
  input[10] = { role: 'user', content: [{ type: 'image', data, mimeType: 'image/png' }], timestamp: 10 };
  const make = () =>
    createExecutionContextWindow({
      sessionId: 'child',
      provider: { id: 'provider' } as never,
      model: { modelId: 'model' } as never,
      plan: ROUTE_PLAN,
      credentialHandle: 'opaque',
      tokenLimit: 900,
      estimate: (values) =>
        values.reduce(
          (count, message) => count + (Array.isArray(message.content) ? 100 : String(message.content).length),
          0,
        ),
    });
  mocks.write.mockImplementation((_owner, _uri, content, options) => {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    if (options.mimeType === 'application/json' && bytes.length > 2 * 1024 * 1024)
      throw new Error('ARTIFACT_TOO_LARGE');
    return { uri: _uri, hash: crypto.createHash('sha256').update(bytes).digest('hex') };
  });
  mocks.read.mockReturnValue({ hash: 'source-hash' });
  const live = await make().prepare(input);
  expect(
    live.messages.some(
      (message) =>
        Array.isArray(message.content) &&
        message.content.some((block) => block.type === 'image' && block.data === data),
    ),
  ).toBe(true);
  const saved = mocks.write.mock.calls.find((call) => String(call[1]).endsWith('-window-state.json'))!;
  const record = JSON.parse(String(saved[2]));
  expect(record.media).toHaveLength(1);
  expect(Buffer.byteLength(String(saved[2]))).toBeLessThan(2 * 1024 * 1024);
  const image = mocks.write.mock.calls.find((call) => String(call[1]).endsWith('.png'))!;
  expect(Buffer.isBuffer(image[2]) && image[2].equals(Buffer.from(data, 'base64'))).toBe(true);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-retained-vision-'));
  try {
    const file = path.join(directory, 'window.json');
    fs.writeFileSync(file, String(saved[2]));
    mocks.list.mockReturnValue([saved[1]]);
    mocks.resolve.mockReturnValue({ absolutePath: file });
    mocks.read.mockImplementation((_owner, uri, options) =>
      uri === record.media[0].uri
        ? { hash: record.media[0].hash, mimeType: 'image/png', imageData: options.includeImageData ? data : undefined }
        : { hash: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') },
    );
    mocks.journal.mockImplementation((_session, select) => [{ executionIdentity: ROUTE_IDENTITY }].filter(select));
    const restored = await make().prepare(input);
    expect(restored.messages).toEqual(live.messages);
    expect(mocks.read).toHaveBeenCalledWith('owner', record.media[0].uri, {
      expectedHash: record.media[0].hash,
      includeImageData: true,
    });
    mocks.read.mockImplementation((_owner, uri) => {
      if (uri === record.media[0].uri) throw new Error('ARTIFACT_HASH_MISMATCH');
      return { hash: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
    });
    await expect(make().prepare(input)).rejects.toThrow('ARTIFACT_HASH_MISMATCH');
    mocks.read.mockImplementation((_owner, uri) =>
      uri === record.media[0].uri
        ? { hash: record.media[0].hash, mimeType: 'application/json', imageData: data }
        : { hash: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') },
    );
    await expect(make().prepare(input)).rejects.toThrow('retained media is not the declared image');
    record.media[0].blockIndex = 999;
    fs.writeFileSync(file, JSON.stringify(record));
    await expect(make().prepare(input)).rejects.toThrow('malformed retained media reference');
    expect(input[10]).toMatchObject({ content: [{ type: 'image', data }] });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
it('blocks before source writes or model calls when a trusted hook denies compaction', async () => {
  mocks.hook.mockResolvedValue(false);
  await expect(create().prepare(messages)).rejects.toThrow('COMPACTION_HOOK_BLOCKED');
  expect(mocks.save).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled();
  expect(mocks.hook).toHaveBeenCalledWith(
    'context.before-compact',
    expect.objectContaining({ sessionId: 'child', projectRoot: 'project-root' }),
  );
});
it('preserves execution ownership and publishes after persistence and source verification', async () => {
  await create().prepare(messages);
  expect(mocks.write).toHaveBeenCalledWith(
    'owner',
    'session://tool-outputs/source-window.json',
    expect.any(String),
    expect.any(Object),
  );
  expect(mocks.verify.mock.invocationCallOrder[0]).toBeLessThan(mocks.write.mock.invocationCallOrder[0]);
  expect(mocks.hook).toHaveBeenLastCalledWith(
    'context.after-compact',
    expect.objectContaining({
      sessionId: 'child',
      payload: expect.objectContaining({ applied: true, sourceHash: 'source-hash' }),
    }),
  );
});
it('uses the verified source references when installing a model-generated checkpoint', async () => {
  const uri = 'session://plans/approved.md';
  const correct = 'a'.repeat(64);
  const mistaken = 'b'.repeat(64);
  mocks.save.mockResolvedValue({
    uri: 'session://tool-outputs/source.json',
    hash: 'source-hash',
    context: '{}',
    stateHash: hashScopedResource('authority'),
    tasks: [],
    artifactRefs: [{ uri, hash: correct }],
  });
  mocks.generate.mockResolvedValue({
    objective: 'goal',
    constraints: [`Plan ${uri}, SHA-256 ${mistaken}`],
    progress: { done: [], inProgress: [], blocked: [] },
    decisions: [],
    failedAttempts: [],
    nextSteps: [],
    criticalContext: [],
    usage: { inputTokens: 500, outputTokens: 30 },
  });
  await create().prepare(messages);
  const sections = mocks.assemble.mock.calls[0][1].sections;
  expect(sections.constraints[0]).toContain(`authorized source sha256:${correct}`);
  expect(sections.constraints[0]).not.toContain(mistaken);
  expect(mocks.verify).toHaveBeenCalled();
});
it('installs and persists the corrected reference in the actual derived handoff', async () => {
  const actual = await vi.importActual<typeof import('./StructuredHandoffBuilder')>('./StructuredHandoffBuilder');
  mocks.assemble.mockImplementation(actual.assembleDerivedContextView);
  mocks.message.mockImplementation(actual.createStructuredHandoffMessage);
  const uri = 'session://plans/approved.md';
  const correct = 'a'.repeat(64);
  const mistaken = 'b'.repeat(64);
  mocks.save.mockResolvedValue({
    uri: 'session://tool-outputs/source.json',
    hash: 'source-hash',
    context: '{}',
    stateHash: hashScopedResource('authority'),
    tasks: [],
    artifactRefs: [{ uri, hash: correct }],
  });
  mocks.generate.mockResolvedValue({
    objective: 'goal',
    constraints: [`Plan ${uri}, SHA-256 ${mistaken}`],
    progress: { done: [], inProgress: [], blocked: [] },
    decisions: [],
    failedAttempts: [],
    nextSteps: [],
    criticalContext: [],
    usage: { inputTokens: 500, outputTokens: 30 },
  });
  const window = createExecutionContextWindow({
    sessionId: 'child',
    provider: { id: 'provider' } as never,
    model: { modelId: 'model' } as never,
    plan: ROUTE_PLAN,
    credentialHandle: 'opaque',
    tokenLimit: 1_000,
    estimate: (values) => values.reduce((n, value) => n + JSON.stringify(value.content).length, 0),
  });
  const result = await window.prepare(messages);
  const handoff = String(result.messages[0].content);
  expect(handoff).toContain(`authorized source sha256:${correct}`);
  expect(handoff).not.toContain(mistaken);
  const saved = mocks.write.mock.calls.find((call) => String(call[1]).endsWith('-window.json'))!;
  expect(JSON.parse(String(saved[2])).message.content).toBe(handoff);
  expect(mocks.verify.mock.invocationCallOrder[0]).toBeLessThan(mocks.write.mock.invocationCallOrder[0]);
});
it('discards the candidate if authoritative execution state changes during generation', async () => {
  mocks.state.mockResolvedValue('revised authority');
  await expect(create().prepare(messages)).rejects.toThrow('COMPACTION_SOURCE_CHANGED');
  expect(mocks.write).not.toHaveBeenCalled();
  expect(mocks.hook).toHaveBeenCalledTimes(1);
});
it('restores portable data across model and effort switches only with verified source and authenticated route', async () => {
  const withThinking = structuredClone(messages);
  withThinking[10] = {
    role: 'assistant',
    content: [
      { type: 'thinking', text: 'ephemeral reasoning' },
      { type: 'text', text: 'source 1' },
      {
        type: 'toolCall',
        id: 'call-1',
        name: 'read',
        arguments: { path: 'source' },
        providerOutputRef: { protocol: 'OpenAIResponses', providerBlockKey: 'tool:1', contentIndex: 2 },
      },
    ],
    model: 'model',
    provider: 'provider',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    timestamp: 1,
    stopReason: 'stop',
  };
  await create().prepare(withThinking);
  const saved = mocks.write.mock.calls.find((call) => String(call[1]).endsWith('-window-state.json'));
  expect(saved).toBeDefined();
  const uri = String(saved![1]);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-context-window-'));
  try {
    const file = path.join(directory, 'window.json');
    fs.writeFileSync(file, String(saved![2]), 'utf8');
    const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    mocks.list.mockReturnValue([uri]);
    mocks.resolve.mockReturnValue({ absolutePath: file });
    mocks.read.mockImplementation((_owner, requested) => ({ hash: requested === uri ? hash : 'source-hash' }));
    mocks.journal.mockImplementation((_session, select) =>
      [
        {
          executionIdentity: {
            providerId: 'provider',
            effectiveModelId: 'model',
            modelSnapshotId: 'snapshot-a',
            routeRevision: 'route-a',
            catalogRevision: 'catalog-a',
            fingerprint: 'provider-snapshot-a-route-a',
          },
        },
      ].filter(select),
    );
    mocks.generate.mockClear();
    const materialized = structuredClone(withThinking);
    const assistant = materialized[10] as AssistantMessage;
    assistant.content = assistant.content
      .filter((block) => block.type !== 'thinking')
      .map((block) => {
        if (block.type !== 'toolCall') return block;
        const { providerOutputRef: _ref, ...portable } = block;
        return portable;
      });
    const next = await create('provider', 'snapshot-b').prepare([
      ...materialized,
      { role: 'user', content: 'next task', timestamp: 20 },
    ]);
    expect(next.summary).toBeUndefined();
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(next.messages.at(-1)?.content).toBe('next task');
    const refreshedCatalog = await create('provider', 'snapshot-b', 'route-a', 'catalog-b').prepare([
      ...materialized,
      { role: 'user', content: 'next task', timestamp: 20 },
    ]);
    expect(refreshedCatalog.summary).toBeUndefined();
    expect(mocks.generate).not.toHaveBeenCalled();
    const switched = await create('provider', 'snapshot-b', 'route-a', 'catalog-b', {
      selectedModelId: 'new-model',
      effectiveModelId: 'new-model',
      canonicalModelId: 'new-model',
      reasoningMode: 'low',
      variantKey: 'new-model-low',
    }).prepare([...materialized, { role: 'user', content: 'continue with selected model', timestamp: 21 }]);
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(switched.messages.at(-1)?.content).toBe('continue with selected model');
    expect(JSON.stringify(switched.messages)).not.toContain('ephemeral reasoning');
    expect(JSON.stringify(switched.messages)).not.toContain('providerOutputRef');
    const changed = structuredClone(materialized);
    changed[0] = { role: 'user', content: 'revised original', timestamp: 0 };
    await create().prepare(changed);
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    await create('another-provider').prepare(materialized);
    expect(mocks.generate).toHaveBeenCalledTimes(2);
    await create('provider', 'snapshot-b', 'route-b').prepare(materialized);
    expect(mocks.generate).toHaveBeenCalledTimes(3);
    for (const field of ['credentialScopeHash', 'endpointHash', 'protocolFamily', 'contractHash', 'bindingIds']) {
      await create('provider', 'snapshot-b', 'route-a', 'catalog-b', {
        [field]: field === 'bindingIds' ? ['changed-binding'] : 'changed',
      }).prepare(materialized);
    }
    expect(mocks.generate).toHaveBeenCalledTimes(8);
    mocks.journal.mockReturnValue([]);
    await create('provider', 'snapshot-b').prepare(materialized);
    expect(mocks.generate).toHaveBeenCalledTimes(9);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('recovers a prior portable-hash mismatch only by matching the archived prefix and retained tail', async () => {
  const old = structuredClone(messages);
  old[2] = {
    role: 'assistant',
    content: [
      {
        type: 'toolCall',
        id: 'call-2',
        name: 'read',
        arguments: { key: 'evidence' },
        providerOutputRef: { protocol: 'OpenAIResponses', providerBlockKey: 'tool:2', contentIndex: 0 },
      },
    ],
    model: 'model',
    provider: 'provider',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    timestamp: 2,
    stopReason: 'stop',
  };
  const current = structuredClone(old);
  const call = (current[2] as AssistantMessage).content[0];
  if (call.type !== 'toolCall') throw new Error('test setup');
  delete call.providerOutputRef;
  const portable = (values: AgentMessage[]) =>
    values.map((value) => {
      if (value.role !== 'assistant') return value;
      const assistant = value as AssistantMessage;
      return {
        ...assistant,
        content: assistant.content.map((block) => {
          if (block.type !== 'toolCall') return block;
          const { providerOutputRef: _ref, ...portable } = block;
          return portable;
        }),
      };
    });
  mocks.project.mockImplementation((_session: string, values: AgentMessage[]) => portable(values));
  mocks.archive.mockReturnValue(portable(old.slice(0, 8)));
  const record = {
    sessionId: 'child',
    routeFingerprint: 'provider-snapshot-a-route-a',
    source: 'session://tool-outputs/source.json',
    sourceHash: 'source-hash',
    count: old.length,
    hash: hashScopedResource(old),
    portableHash: hashScopedResource(old),
    window: [{ role: 'user', content: 'retained state', timestamp: 1 }, ...old.slice(8)],
  };
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-context-archive-'));
  try {
    const file = path.join(directory, 'window.json');
    fs.writeFileSync(file, JSON.stringify(record), 'utf8');
    const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    mocks.list.mockReturnValue(['session://tool-outputs/old-window-state.json']);
    mocks.resolve.mockReturnValue({ absolutePath: file });
    mocks.read.mockReturnValue({ hash });
    mocks.journal.mockImplementation((_session, select) =>
      [
        {
          executionIdentity: {
            providerId: 'provider',
            effectiveModelId: 'model',
            modelSnapshotId: 'snapshot-a',
            routeRevision: 'route-a',
            catalogRevision: 'catalog-a',
            fingerprint: 'provider-snapshot-a-route-a',
          },
        },
      ].filter(select),
    );
    const nextInput = [...current, { role: 'user' as const, content: 'continue', timestamp: 20 }];
    const restored = await create().prepare(nextInput);
    expect(restored.summary).toBeUndefined();
    expect(mocks.archive).toHaveBeenCalledWith('child', record.source, record.sourceHash);
    expect(mocks.generate).not.toHaveBeenCalled();
    mocks.archive.mockReturnValue([
      { role: 'user', content: 'different original', timestamp: 0 },
      ...portable(old.slice(1, 8)),
    ]);
    await create().prepare(nextInput);
    expect(mocks.generate).toHaveBeenCalledTimes(1);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
it('rejects an installed view of this route that is not the record this module wrote', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-window-state-'));
  try {
    const file = path.join(directory, 'window-state.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        sessionId: 'child',
        routeFingerprint: ROUTE_IDENTITY.fingerprint,
        source: 'session://tool-outputs/source.json',
        sourceHash: 'source-hash',
        count: 'all',
        hash: 'h',
        portableHash: 'p',
        window: [],
      }),
    );
    mocks.list.mockReturnValue(['session://tool-outputs/source-window-state.json']);
    mocks.resolve.mockReturnValue({ absolutePath: file });
    mocks.read.mockReturnValue({ hash: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') });
    const window = createExecutionContextWindow({
      sessionId: 'child',
      provider: { id: 'provider' } as never,
      model: { modelId: 'model' } as never,
      plan: ROUTE_PLAN,
      credentialHandle: 'opaque',
      tokenLimit: 900,
      estimate: (values) => values.length,
    });
    mocks.journal.mockImplementation((_session, select) => [{ executionIdentity: ROUTE_IDENTITY }].filter(select));
    await expect(window.prepare([{ role: 'user', content: 'small input', timestamp: 1 }])).rejects.toMatchObject({
      code: 'CONTEXT_WINDOW_INVALID',
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('hands the summarizer each image as its stored reference, in place', async () => {
  const input = structuredClone(messages);
  input[3] = { role: 'user', content: [{ type: 'image', data: 'cGl4ZWxz', mimeType: 'image/png' }], timestamp: 3 };
  mocks.project.mockImplementation((_session: string, values: AgentMessage[]) =>
    values.map((message) =>
      message.role === 'user' && Array.isArray(message.content)
        ? { ...message, content: 'Image: session://tool-outputs/media-x.png sha256:x' }
        : message,
    ),
  );
  await create().prepare(input);
  expect(mocks.serialize.mock.calls[0]![0]).toContainEqual(
    expect.objectContaining({ content: 'Image: session://tool-outputs/media-x.png sha256:x', timestamp: 3 }),
  );
});

it('injects host task, capture, open-work and failure facts across repeated compactions with stable journal coordinates', async () => {
  const actual = await vi.importActual<typeof import('./StructuredHandoffBuilder')>('./StructuredHandoffBuilder');
  mocks.serialize.mockImplementation(actual.serializeHandoffSourceTranscript);
  mocks.assemble.mockImplementation(actual.assembleDerivedContextView);
  mocks.message.mockImplementation(actual.createStructuredHandoffMessage);

  const task = {
    id: 'task-r5',
    subject: 'Verify black hair',
    description: 'desc',
    status: 'in_progress',
    statusReason: 'incompatible capture pending',
    blockedBy: [],
    blocks: [],
    completionRequirements: [],
    executionRequired: true,
    executionIds: [],
    revision: 1,
    createdAt: 1,
    updatedAt: 5,
  };
  const errA = {
    role: 'toolResult' as const,
    toolCallId: 'c1',
    toolName: 'rdc_probe',
    content: [{ type: 'text' as const, text: 'failed to switch capture' }],
    isError: true,
    details: { runtimeRecovery: { status: 'blocked', code: 'RDC_SWITCH_FAILED', exit: 'ask-user' } },
    timestamp: 2,
  };
  const errB = {
    role: 'toolResult' as const,
    toolCallId: 'c2',
    toolName: 'shell',
    content: [{ type: 'text' as const, text: 'command hit RDC_REPLAY_STALLED' }],
    isError: true,
    timestamp: 3,
  };
  const stubSections = {
    objective: 'Stub summary that ignores failure codes',
    constraints: [],
    progress: { done: [], inProgress: [], blocked: [] },
    decisions: [],
    failedAttempts: [],
    nextSteps: [],
    criticalContext: [],
    usage: { inputTokens: 200, outputTokens: 20 },
  };
  mocks.generate.mockResolvedValue(stubSections);
  mocks.save.mockImplementation(async () => ({
    uri: 'session://tool-outputs/source.json',
    hash: 'source-hash',
    context: '{}',
    stateHash: hashScopedResource('authority'),
    tasks: [task],
    artifactRefs: [],
    openWork: {
      frontier: { checkpointId: 'cp-1', text: 'Tell the normal lighting term apart from the value amplification.' },
      challenges: [{ challengeId: 'ch-4', target: 'claim c-2', followUp: 'Replay with the lighting term removed.' }],
      omittedChallenges: 0,
    },
  }));

  const window = createExecutionContextWindow({
    sessionId: 'child',
    provider: { id: 'provider' } as never,
    model: { modelId: 'model' } as never,
    plan: ROUTE_PLAN,
    credentialHandle: 'opaque',
    tokenLimit: 1_500,
    estimate: (values) => values.reduce((n, value) => n + JSON.stringify(value.content).length, 0),
    readCaptureFacts: () => ({
      contextId: 'ctx-live',
      replaySessionId: 'rep-live',
      inputId: 'white-hair',
      signedEntryInputId: 'black-hair',
      signedEntryContextId: 'ctx-entry',
      matchesSignedEntry: false,
      readiness: { state: 'blocked', code: 'RDC_CONTEXT_QUARANTINED', exit: 'agent-recover' },
    }),
  });

  const batch1: AgentMessage[] = [
    { role: 'user', content: 'start', timestamp: 1 },
    errA,
    errB,
    ...Array.from({ length: 12 }, (_, i) => ({
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text: `step-${i} ${'detail '.repeat(16)}` }],
      model: 'model',
      provider: 'provider',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      stopReason: 'stop' as const,
      timestamp: 10 + i,
    })),
  ];

  const first = await window.prepare(batch1);
  const firstSummary = String(first.messages[0].content);
  expect(firstSummary).toContain('task-r5 | Verify black hair | in_progress');
  expect(firstSummary).toContain('RDC_SWITCH_FAILED');
  expect(firstSummary).toContain('RDC_REPLAY_STALLED');
  expect(firstSummary).toContain('signedEntry=black-hair | signedEntryMatch=no');

  // Second compaction adds more canonical messages without repeating errA/errB in the tail;
  // full canonical journal in `save` ensures host facts still preserve both codes, while
  // the prior derived summary has no `#N` coordinate and new canonical entries keep `#N`.
  const batch2: AgentMessage[] = [
    ...batch1,
    ...Array.from({ length: 12 }, (_, i) => ({
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text: `second-${i} ${'detail '.repeat(16)}` }],
      model: 'model',
      provider: 'provider',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      stopReason: 'stop' as const,
      timestamp: 50 + i,
    })),
  ];
  const second = await window.prepare(batch2);
  const secondSummary = String(second.messages[0].content);
  expect(secondSummary).toContain('RDC_SWITCH_FAILED');
  expect(secondSummary).toContain('RDC_REPLAY_STALLED');
  expect(secondSummary).toContain('task-r5 | Verify black hair | in_progress');
  // The summarizer never mentions the open Challenge or the next check; the host writes both, every time.
  for (const summary of [firstSummary, secondSummary]) {
    expect(summary).toContain('- Challenge ch-4 | on claim c-2 | Replay with the lighting term removed.');
    expect(summary).toContain(
      '- Next check (checkpoint cp-1): Tell the normal lighting term apart from the value amplification.',
    );
  }

  const secondTranscriptCall = mocks.generate.mock.calls[1][0].transcript as string;
  expect(secondTranscriptCall).toContain('prior-derived-context');
  expect(secondTranscriptCall).toContain('#15 ');
  expect(secondTranscriptCall).not.toContain('#0 timestamp:10');
});
