import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createTestRequestPlan } from '../../testing/createTestRequestPlan';
import { RequestEnvelopeBuilder } from './RequestEnvelopeBuilder';
import { RequestSnapshotStore } from './RequestSnapshotStore';
import type { RequestEnvelopeSnapshot } from '@shared/types/rdcRuntime';

let rootPath = '';
let store: RequestSnapshotStore;

const sampleSnapshot = (overrides: Partial<RequestEnvelopeSnapshot> = {}): RequestEnvelopeSnapshot => ({
  id: 'snap-1',
  createdAt: '2026-07-20T00:00:00.000Z',
  sessionId: 'session-a',
  turnId: 'turn-1',
  callIndex: 1,
  route: { providerId: 'p', modelId: 'm', protocol: 'OpenAIResponses' },
  requestPlan: createTestRequestPlan({
    providerId: 'p',
    adapterId: 'openai-responses',
    catalogRevision: 'test-catalog',
    routeRevision: 'test-route',
    selectedModelId: 'm',
    effectiveModelId: 'm',
    appliedBindingIds: [],
    route: { protocol: 'OpenAIResponses', baseUrl: 'https://example.test', source: 'catalog' },
    headers: {},
    bodyPatch: {},
    contextBudgetTokens: 256_000,
    contextMode: 'normal',
    contextWindowTokens: 256_000,
    activeTierId: 'default',
    fastMode: false,
    reasoningWire: {
      selection: 'off',
      control: { kind: 'none', supportsOff: true, levels: [], defaultSelection: 'off', wireProfile: { kind: 'none' } },
    },
  }),
  promptPlan: {
    id: 'plan',
    segments: [],
    systemPrompt: 'Authorization: [REDACTED]',
    totalTokenEstimate: 1,
    stablePrefix: { fingerprint: 'prefix', segmentIds: [], sourceHashes: [], tokenEstimate: 1, volatileSegmentIds: [] },
    diagnostics: [],
  },
  messages: [{ role: 'user', content: 'hello' }],
  tools: [{ name: 'read_file' }],
  controls: {},
  reasoning: {
    semantic: 'opaque',
    source: 'provider',
    displayLabel: 'Reasoning metadata',
    carrier: 'opaque-provider-state',
    artifactFormat: 'provider.opaque',
    artifactVersion: 'v1',
    compatibilityGroup: 'test',
    continuation: 'exact-execution',
  },
  cache: {
    enabled: false,
    mode: 'none',
    keyCarrier: 'none',
    breakpointCarrier: 'none',
    ttl: 'none',
    breakpoint: 'none',
    stableSegmentIds: [],
    stableTokenEstimate: 0,
    providerReported: false,
    reason: 'test',
  },
  redactions: [{ path: 'promptPlan.systemPrompt', reason: 'credential' }],
  composition: { deferredTools: [{ name: 'mcp__docs__search', source: 'mcp', chars: 120 }], delegates: ['analyzer'] },
  ...overrides,
});

beforeEach(() => {
  rootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-snapshot-'));
  store = new RequestSnapshotStore(rootPath);
});

afterEach(() => {
  fs.rmSync(rootPath, { recursive: true, force: true });
});

describe('RequestSnapshotStore', () => {
  it('counts committed attempts across ordinary, auxiliary and child turns without reading request bodies', () => {
    store.write(sampleSnapshot());
    store.write(sampleSnapshot({ id: 'failed-2', callIndex: 2 }));
    store.write(sampleSnapshot({ id: 'compact', turnId: 'compaction-handoff-one' }));
    store.write(sampleSnapshot({ id: 'child', sessionId: 'session-a::subagent::one', turnId: 'child-turn' }));
    store.write(sampleSnapshot({ id: 'nested', sessionId: 'session-a::subagent::one::subagent::two' }));
    store.write(sampleSnapshot({ id: 'foreign', sessionId: 'session-a-other' }));
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw new Error('request bodies must not be read');
    });
    try {
      const usage = store.readUsage('session-a');
      expect(usage).toMatchObject({
        scopeId: 'session-a',
        committedRequests: { own: 3, descendants: 2, total: 5 },
        isReservation: false,
        source: 'committed-request-snapshots',
      });
      expect(store.readUsage('session-a::subagent::one').committedRequests).toEqual({
        own: 1,
        descendants: 1,
        total: 2,
      });
      expect(store.readUsage('absent').committedRequests).toEqual({ own: 0, descendants: 0, total: 0 });
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
    store.complete('snap-1', 'session-a', 'turn-1', { inputTokens: 1, outputTokens: 1 });
    expect(store.readUsage('session-a').committedRequests.total).toBe(5);
    expect(new RequestSnapshotStore(rootPath).readUsage('session-a').committedRequests.total).toBe(5);
  });

  it('answers in the same few numbers however many executions and turns the session has made', () => {
    const commit = (scope: string, turn: string) => {
      const dir = path.join(rootPath, scope, turn);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '001-request.json'), '{}');
    };
    commit('session-a', 'turn-0');
    const before = JSON.stringify(store.readUsage('session-a'), null, 2);
    for (let turn = 1; turn < 120; turn++) commit('session-a', `turn-${turn}`);
    for (let child = 0; child < 80; child++) commit(`session-a--subagent--${child}`, 'child-turn');
    const after = store.readUsage('session-a');
    expect(after.committedRequests).toEqual({ own: 120, descendants: 80, total: 200 });
    // Only the digits of the counts may differ.
    expect(JSON.stringify(after, null, 2).length - before.length).toBeLessThan(10);
  });

  it('fails closed on an unreadable request inventory instead of returning zero attempts', () => {
    store.write(sampleSnapshot());
    const read = vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      throw new Error('EACCES');
    });
    try {
      expect(() => store.readUsage('session-a')).toThrow('EACCES');
    } finally {
      read.mockRestore();
    }
  });

  it('rejects linked scope inventories without following them', () => {
    fs.mkdirSync(path.join(rootPath, 'foreign'));
    fs.symlinkSync(path.join(rootPath, 'foreign'), path.join(rootPath, 'session-a'), 'junction');
    expect(() => store.readUsage('session-a')).toThrow('REQUEST_USAGE_SCOPE_NOT_DIRECTORY');
  });

  it('does not follow a linked child scope or delete the owning session when cleanup cannot verify it', () => {
    store.write(sampleSnapshot());
    const target = path.join(rootPath, 'foreign');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'keep.txt'), 'untouched');
    fs.symlinkSync(target, path.join(rootPath, 'session-a--subagent--child'), 'junction');
    expect(() => store.removeSession('session-a')).toThrow('REQUEST_SNAPSHOT_SCOPE_NOT_DIRECTORY');
    expect(store.read('session-a', 'turn-1', 'snap-1')).not.toBeNull();
    expect(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8')).toBe('untouched');
  });

  it('rejects linked turn inventories and non-file commits instead of silently undercounting', () => {
    store.write(sampleSnapshot());
    const scope = path.join(rootPath, 'session-a');
    const target = path.join(rootPath, 'foreign');
    fs.mkdirSync(target);
    const linkedTurn = path.join(scope, 'linked-turn');
    fs.symlinkSync(target, linkedTurn, 'junction');
    expect(() => store.readUsage('session-a')).toThrow('REQUEST_USAGE_TURN_LINK_DENIED');
    fs.unlinkSync(linkedTurn);
    fs.mkdirSync(path.join(scope, 'turn-1', '002-non-file.json'));
    expect(() => store.readUsage('session-a')).toThrow('REQUEST_USAGE_COMMIT_NOT_FILE');
  });

  it('reports no committed attempts when no request store exists without creating it', () => {
    const missing = path.join(rootPath, 'not-created');
    expect(new RequestSnapshotStore(missing).readUsage('session-a').committedRequests.total).toBe(0);
    expect(fs.existsSync(missing)).toBe(false);
  });

  it('stores a request as a manifest naming its redacted parts, each redaction at its path from the request', () => {
    const snapshot = new RequestEnvelopeBuilder().build({
      ...sampleSnapshot(),
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'user', content: [{ type: 'text', text: 'key sk-abcdefghijklmnopqrstuvwx' }] },
      ],
    });
    store.write(snapshot);
    store.complete(snapshot.id, 'session-a', 'turn-1', { inputTokens: 12, outputTokens: 3 });

    const stored = store.read('session-a', 'turn-1', snapshot.id)!;
    const { manifest } = stored;
    expect(manifest).toMatchObject({ id: snapshot.id, route: snapshot.route, usage: { inputTokens: 12 } });
    expect(manifest.redactions).toContainEqual(
      expect.objectContaining({ path: 'messages[1].content[0].text', reason: 'credential-like text' }),
    );
    expect(manifest.messages.map((hash) => stored.part(hash, z.unknown()))).toEqual(snapshot.messages);
    expect(stored.part(manifest.promptPlan.systemPrompt, z.string())).toBe(snapshot.promptPlan.systemPrompt);
    expect(stored.part(manifest.tools, z.unknown())).toEqual(snapshot.tools);
    expect(stored.part(manifest.requestPlan, z.unknown())).toEqual(snapshot.requestPlan);
    expect(JSON.stringify(snapshot.messages)).not.toContain('sk-abcdefghijklmnopqrstuvwx');
  });

  it('writes, per request, the manifest and only the parts no earlier request of the scope stored', () => {
    const history = [{ role: 'user', content: 'first question' }];
    const writes = vi.spyOn(fs, 'writeFileSync');
    const blobWrites = () =>
      writes.mock.calls.filter(([file]) => String(file).includes(`${path.sep}.blobs${path.sep}`)).length;
    try {
      store.write(sampleSnapshot({ messages: history }));
      const first = blobWrites();
      store.write(
        sampleSnapshot({
          id: 'snap-2',
          callIndex: 2,
          messages: [...history, { role: 'assistant', content: [{ type: 'text', text: 'an answer' }] }],
        }),
      );
      // The second request adds one message; its prompt, tools, plan and controls are those of the first.
      expect(blobWrites() - first).toBe(1);
      const segmentWrites = writes.mock.calls.filter(([file]) => String(file).endsWith('prompt-segments.meta'));
      expect(segmentWrites).toHaveLength(1);
    } finally {
      writes.mockRestore();
    }
    expect(store.read('session-a', 'turn-1', 'snap-2')!.manifest.messages).toHaveLength(2);
  });

  it('writes again a part a crash left short, and reports a part whose content does not match its name', () => {
    store.write(sampleSnapshot());
    const blobs = path.join(rootPath, 'session-a', '.blobs');
    const { manifest } = store.read('session-a', 'turn-1', 'snap-1')!;
    const messageBlob = path.join(blobs, `${manifest.messages[0]}.json`);
    const whole = fs.readFileSync(messageBlob, 'utf8');
    fs.writeFileSync(messageBlob, whole.slice(0, 5));

    // Another process writes a request carrying the same message.
    const restarted = new RequestSnapshotStore(rootPath);
    restarted.write(sampleSnapshot({ id: 'snap-2', callIndex: 2 }));
    expect(fs.readFileSync(messageBlob, 'utf8')).toBe(whole);

    fs.writeFileSync(messageBlob, whole.replace('hello', 'jello'));
    const stored = restarted.read('session-a', 'turn-1', 'snap-2')!;
    expect(() => stored.part(manifest.messages[0]!, z.unknown())).toThrow(
      expect.objectContaining({ code: 'STORAGE_CORRUPT' }),
    );
  });

  it('writes the manifest once, compactly, and records the completion beside it', () => {
    store.write(sampleSnapshot());
    const turnDir = path.join(rootPath, 'session-a', 'turn-1');
    const file = path.join(
      turnDir,
      fs.readdirSync(turnDir).find((name) => name.endsWith('.json'))!,
    );
    const written = fs.readFileSync(file, 'utf8');
    expect(written).not.toContain('\n');

    store.complete('snap-1', 'session-a', 'turn-1', { inputTokens: 7, outputTokens: 2 });
    expect(fs.readFileSync(file, 'utf8')).toBe(written);
    expect(store.read('session-a', 'turn-1', 'snap-1')!.manifest).toMatchObject({
      usage: { inputTokens: 7, outputTokens: 2 },
      completedAt: expect.any(String),
    });
    expect(store.nextCallIndex('session-a', 'turn-1')).toBe(2);
  });

  it('names a request stored whole, in the earlier format, without touching it, and reports damaged JSON', () => {
    store.write(sampleSnapshot());
    const turnDir = path.join(rootPath, 'session-a', 'turn-1');
    const file = path.join(
      turnDir,
      fs.readdirSync(turnDir).find((name) => name.endsWith('.json'))!,
    );
    const whole = JSON.stringify(sampleSnapshot());
    fs.writeFileSync(file, whole);
    expect(() => store.read('session-a', 'turn-1', 'snap-1')).toThrow(
      expect.objectContaining({ code: 'STORAGE_SCHEMA' }),
    );
    expect(fs.readFileSync(file, 'utf8')).toBe(whole);
    expect(fs.readdirSync(turnDir).some((name) => name.includes('.corrupt-'))).toBe(false);

    fs.writeFileSync(file, '{"id":');
    expect(() => store.read('session-a', 'turn-1', 'snap-1')).toThrow(
      expect.objectContaining({ code: 'STORAGE_CORRUPT' }),
    );
  });

  it('clears every stored request, and stores the next request afresh', async () => {
    store.write(sampleSnapshot());
    store.write(sampleSnapshot({ id: 'child', sessionId: 'session-a::subagent::one' }));
    expect(await store.occupiedBytes()).toBeGreaterThan(0);

    await store.clear();
    expect(await store.occupiedBytes()).toBe(0);
    expect(store.read('session-a', 'turn-1', 'snap-1')).toBeNull();

    store.write(sampleSnapshot({ id: 'snap-2' }));
    const stored = store.read('session-a', 'turn-1', 'snap-2')!;
    expect(stored.part(stored.manifest.messages[0]!, z.unknown())).toEqual({ role: 'user', content: 'hello' });
  });

  it('projects prompt resources and mailbox commits without parsing full current requests', () => {
    const segment = {
      id: 'project-instruction',
      kind: 'scoped-instruction' as const,
      scope: 'project' as const,
      sourcePath: 'D:/project/AGENTS.md',
      sourceHash: 'source-hash',
      precedence: 1,
      content: 'instruction',
      stability: 'stable' as const,
      tokenEstimate: 2,
    };
    const delivery = {
      executionId: 'execution-1',
      generation: 1,
      direction: 'to_parent' as const,
      throughSequence: 2,
      messageIds: ['message-1'],
    };
    const snapshot = sampleSnapshot({
      promptPlan: { ...sampleSnapshot().promptPlan, segments: [segment] },
      mailboxDeliveries: [delivery],
    });
    store.write(snapshot);
    expect(store.nextCallIndex('session-a', 'turn-1')).toBe(2);
    const requestFile = fs
      .readdirSync(path.join(rootPath, 'session-a', 'turn-1'))
      .find((name) => name.endsWith('.json'))!;
    fs.writeFileSync(path.join(rootPath, 'session-a', 'turn-1', requestFile), 'invalid full request', 'utf8');
    expect(store.listPromptSegments('session-a')).toEqual([segment]);
    expect(store.listMailboxDeliveries('session-a')).toEqual([delivery]);

    // Once read, the scope's deliveries are kept by this store's own writes rather than read back.
    const later = { ...delivery, throughSequence: 3, messageIds: ['message-2'] };
    const reads = vi.spyOn(fs, 'readdirSync');
    try {
      store.write(sampleSnapshot({ id: 'snap-2', callIndex: 2, mailboxDeliveries: [later] }));
      reads.mockClear();
      expect(store.listMailboxDeliveries('session-a')).toEqual([delivery, later]);
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
    expect(new RequestSnapshotStore(rootPath).listMailboxDeliveries('session-a')).toEqual([delivery, later]);
  });
});
