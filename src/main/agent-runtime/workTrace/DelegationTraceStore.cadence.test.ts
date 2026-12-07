import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushLatestWrites, removeDirectoryAfterLatestWrites } from '../../runtime/atomicFile';
import { storageCounters } from '../../runtime/storageCounters';
import { delegationTraceStore } from './DelegationTraceStore';
import type { AgentEventOf, AgentEventPayloadMap, AgentEventType } from '@shared/types/agentRuntime';
import type { DelegationTraceChange, DelegationTraceHeader } from '@shared/types/delegationTrace';

const fixture = vi.hoisted(() => ({ root: '', publish: vi.fn() }));
vi.mock('../../sessions/store/sessionStores', () => ({
  sessionRecordStore: {
    findSessionLocation: (id: string) => (id === 'owner' ? { project: {}, sessionPath: fixture.root } : null),
  },
}));
vi.mock('../orchestration/WorkflowProjectionPublisher', () => ({
  workflowProjectionPublisher: { publish: fixture.publish },
}));
vi.mock('../../runtime/RuntimeLogService', () => ({ runtimeLogService: { log: vi.fn() } }));

beforeEach(() => {
  vi.useFakeTimers();
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-delegation-cadence-'));
});

afterEach(async () => {
  vi.useRealTimers();
  await flushLatestWrites();
  fs.rmSync(fixture.root, { recursive: true, force: true });
  fixture.publish.mockReset();
});

const WAIT_IDENTITY = 'child\u0000\u0000';
let clock = 1;

function event<T extends AgentEventType>(type: T, payload: AgentEventPayloadMap[T]): AgentEventOf<T> {
  clock += 1;
  return { id: `event-${clock}`, type, timestamp: clock, payload };
}

function start(callId: string, mode: 'wait' | 'background' = 'wait'): void {
  delegationTraceStore.start('owner', {
    parentToolCallId: callId,
    task: 'Inspect',
    profile: 'general',
    mode,
    ...(mode === 'background' ? { executionId: 'execution', generation: 1 } : {}),
    childSessionId: 'child',
    invocation: '{}',
    status: 'running',
    startedAt: 1,
  });
}

const thinkingRef = (block: number) => ({ protocol: 'test', providerBlockKey: `thinking:${block}`, contentIndex: 0 });

function think(callId: string, text: string, block = 0, identity = WAIT_IDENTITY): void {
  delegationTraceStore.event(
    'owner',
    callId,
    identity,
    event('assistant.thinking_delta', { text, providerOutputRef: thinkingRef(block) }),
  );
}

function startTool(callId: string, toolCallId: string, identity = WAIT_IDENTITY): void {
  delegationTraceStore.event(
    'owner',
    callId,
    identity,
    event('tool.started', { toolCallId, toolName: 'read_file', args: { path: toolCallId } }),
  );
}

function journalPath(callId: string): string {
  return path.join(fixture.root, 'delegations', `${createHash('sha256').update(callId).digest('hex')}.jsonl`);
}

function journal(callId: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(journalPath(callId), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

it('appends the deltas of one stream interval in one write, then only the new characters', () => {
  start('stream');
  for (let index = 0; index < 50; index += 1) {
    think('stream', `step ${index}. `);
    vi.advanceTimersByTime(10);
  }
  // Hidden reasoning changes nothing a trace keeps and starts no persist.
  delegationTraceStore.event(
    'owner',
    'stream',
    WAIT_IDENTITY,
    event('assistant.thinking_delta', {
      text: '',
      thinking: { kind: 'opaque', source: 'unknown', visibility: 'hidden' },
      providerOutputRef: thinkingRef(1),
    }),
  );
  expect(journal('stream').map((line) => line.kind)).toEqual(['start']);
  vi.advanceTimersByTime(100);
  const first = journal('stream');
  expect(first.map((line) => line.kind)).toEqual(['start', 'text', 'shape', 'header']);
  expect(first[1]).toMatchObject({
    cell: expect.stringMatching(/^thinking:/),
    set: expect.stringContaining('step 49. '),
  });

  think('stream', 'More.');
  vi.advanceTimersByTime(600);
  expect(journal('stream').slice(first.length)).toEqual([
    expect.objectContaining({ kind: 'text', append: 'More.' }),
    expect.objectContaining({ kind: 'header' }),
  ]);
});

it('writes the head once per lifecycle change, however much the child streams', () => {
  const before = storageCounters.snapshot().latest.requested;
  start('head');
  delegationTraceStore.updateTask(
    'owner',
    'head',
    WAIT_IDENTITY,
    {
      capsule: {
        goal: 'Inspect',
        task: 'Inspect config',
        scope: 'Read only',
        acceptedFacts: [],
        hypotheses: [],
        challengeRefs: [],
        negativePaths: [],
        inputArtifactRefs: [],
        outputRequirements: 'Findings',
        stopConditions: [],
        requiredSkillIds: [],
        budget: { maxToolCalls: 4, maxWallTimeMs: 60_000 },
      },
      completionRequirements: [],
    },
    'Prompt',
  );
  delegationTraceStore.setPreparedRoute('owner', 'head', WAIT_IDENTITY, {
    providerId: 'provider',
    modelId: 'model',
    reasoningLevel: 'medium',
  });
  for (let index = 0; index < 200; index += 1) {
    think('head', `thought ${index} `);
    if (index % 50 === 0) startTool('head', `tool-${index}`);
    vi.advanceTimersByTime(20);
  }
  delegationTraceStore.finish('owner', 'head', WAIT_IDENTITY, 'complete', 'Done');
  delegationTraceStore.setParentReceipt('owner', 'head', { ok: true });
  expect(storageCounters.snapshot().latest.requested - before).toBe(5);
});

it('tells the renderer at most twice a second, with the head each notice describes', async () => {
  start('publish');
  const changes: Array<{ at: number; change: DelegationTraceChange }> = [];
  fixture.publish.mockImplementation((_channel: string, change: DelegationTraceChange) =>
    changes.push({ at: Date.now(), change }),
  );
  for (let index = 0; index < 10; index += 1) {
    startTool('publish', `tool-${index}`);
    vi.advanceTimersByTime(100);
  }
  vi.advanceTimersByTime(1_000);
  expect(changes.length).toBeGreaterThan(0);
  expect(changes.length).toBeLessThanOrEqual(3);
  for (let index = 1; index < changes.length; index += 1) {
    expect(changes[index]!.at - changes[index - 1]!.at).toBeGreaterThanOrEqual(500);
  }
  for (const { change } of changes) expect(change.header.revision).toBe(change.revision);
  const page = await delegationTraceStore.read('owner', 'publish', 0, 0);
  expect(changes.at(-1)!.change.header).toEqual(page.header);
});

it('reads back the persisted prefix after a crash and never starts the record twice', async () => {
  start('crash');
  think('crash', 'Kept. ');
  vi.advanceTimersByTime(600);
  startTool('crash', 'read');
  vi.advanceTimersByTime(1);
  think('crash', 'Lost with the process.');
  await flushLatestWrites();

  vi.resetModules();
  const restarted = (await import('./DelegationTraceStore')).delegationTraceStore;
  const page = await restarted.read('owner', 'crash', 0, 40);
  expect(page.header?.status).toBe('interrupted');
  expect(page.total).toBe(1);
  const [step] = page.steps;
  expect(step?.block.items).toEqual([
    expect.objectContaining({ kind: 'thinking', thinking: expect.objectContaining({ text: 'Kept. ' }) }),
  ]);
  expect(step?.block.toolCalls).toEqual([expect.objectContaining({ id: 'read', status: 'error' })]);

  // The head never landed: the journal's own start line still says the record exists.
  fs.rmSync(`${journalPath('crash')}.head.json`);
  restarted.start('owner', {
    parentToolCallId: 'crash',
    task: 'Inspect',
    profile: 'general',
    mode: 'wait',
    childSessionId: 'child',
    invocation: '{}',
    status: 'running',
    startedAt: 1,
  });
  expect(journal('crash').filter((line) => line.kind === 'start')).toHaveLength(1);
  expect(() =>
    restarted.start('owner', {
      parentToolCallId: 'crash',
      task: 'Inspect',
      profile: 'general',
      mode: 'wait',
      childSessionId: 'another-child',
      invocation: '{}',
      status: 'running',
      startedAt: 1,
    }),
  ).toThrow(/DELEGATION_TRACE_ID_CONFLICT/);
});

it('keeps a parent receipt given while the child runs and raises the revision with every change', async () => {
  const identity = 'child\u0000execution\u00001';
  start('receipt', 'background');
  const revisions: number[] = [];
  fixture.publish.mockImplementation((_channel: string, change: DelegationTraceChange) =>
    revisions.push(change.revision),
  );
  delegationTraceStore.setParentReceipt('owner', 'receipt', { ok: true, data: { text: 'Early receipt' } });
  think('receipt', 'Working. ', 0, identity);
  vi.advanceTimersByTime(600);
  startTool('receipt', 'read', identity);
  vi.advanceTimersByTime(600);
  delegationTraceStore.finish('owner', 'receipt', identity, 'complete', 'Child final');
  const finished = (await delegationTraceStore.read('owner', 'receipt', 0, 0)).header;
  expect(finished).toMatchObject({ status: 'complete', parentReceiptAvailable: true });
  expect(finished?.parentReceiptPreview).toContain('Early receipt');

  delegationTraceStore.setParentReceipt('owner', 'receipt', { ok: true, data: { text: 'Late receipt' } });
  const updated = (await delegationTraceStore.read('owner', 'receipt', 0, 0)).header;
  expect(updated?.parentReceiptPreview).toContain('Late receipt');
  expect(updated!.revision).toBeGreaterThan(finished!.revision);
  expect(revisions).toEqual([...revisions].sort((left, right) => left - right));
  expect(new Set(revisions).size).toBe(revisions.length);
});

it('names a journal of the earlier whole-block format and leaves it as it is', async () => {
  const header: DelegationTraceHeader = {
    parentToolCallId: 'earlier',
    task: 'Inspect',
    taskLength: 7,
    taskAvailable: false,
    invocationAvailable: true,
    profile: 'general',
    mode: 'wait',
    childSessionId: 'child',
    status: 'complete',
    startedAt: 1,
    updatedAt: 2,
    total: 1,
    revision: 2,
  };
  const target = journalPath('earlier');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const block = { id: 'loop-0', kind: 'llm_turn', title: 'LLM turn', status: 'complete', toolCalls: [] };
  const bytes = [
    { kind: 'start', header: { ...header, status: 'running', revision: 0 } },
    { kind: 'block', step: { id: 'loop-0', block, revision: 1 } },
    { kind: 'header', header },
  ]
    .map((line) => JSON.stringify(line))
    .join('\n')
    .concat('\n');
  fs.writeFileSync(target, bytes);
  fs.writeFileSync(`${target}.head.json`, JSON.stringify(header));

  expect(await delegationTraceStore.read('owner', 'earlier', 0, 40)).toMatchObject({
    steps: [],
    error: 'STORAGE_SCHEMA',
    errorDetail: `${target}:2`,
  });
  expect(fs.readFileSync(target, 'utf8')).toBe(bytes);
  expect((await delegationTraceStore.read('owner', 'earlier', 0, 0)).header?.status).toBe('complete');
});

it('keeps the journal within four times what the record holds over a long streaming run', () => {
  start('budget');
  for (let round = 0; round < 20; round += 1) {
    for (let delta = 0; delta < 300; delta += 1) {
      think('budget', `round ${round} reasoning step ${delta}. `, round);
      vi.advanceTimersByTime(10);
    }
    delegationTraceStore.event(
      'owner',
      'budget',
      WAIT_IDENTITY,
      event('tool.requested', {
        toolCall: { id: `tool-${round}`, name: 'read_file', arguments: { path: `file-${round}` } },
        providerOutputRef: { protocol: 'test', providerBlockKey: `tool:${round}`, contentIndex: 1 },
      }),
    );
    vi.advanceTimersByTime(1);
    startTool('budget', `tool-${round}`);
    vi.advanceTimersByTime(50);
    delegationTraceStore.event(
      'owner',
      'budget',
      WAIT_IDENTITY,
      event('tool.completed', {
        toolCallId: `tool-${round}`,
        toolName: 'read_file',
        result: { ok: true, data: { content: `contents of file ${round}` }, duration_ms: 50 },
      }),
    );
    vi.advanceTimersByTime(50);
    delegationTraceStore.event(
      'owner',
      'budget',
      WAIT_IDENTITY,
      event('assistant.completed', { text: '', stopReason: 'tool_use' }),
    );
    vi.advanceTimersByTime(10);
  }
  delegationTraceStore.finish('owner', 'budget', WAIT_IDENTITY, 'complete', 'Done');
  const sample = storageCounters.snapshot().delegations.at(-1)!;
  expect(sample.appendBytes).toBe(fs.statSync(journalPath('budget')).size);
  expect(sample.appendBytes).toBeLessThanOrEqual(sample.contentBytes * 4);
});

it('stops writing a deleted session and never brings its directory back', async () => {
  start('removed');
  think('removed', 'Queued.');
  delegationTraceStore.removeSession('owner');
  await removeDirectoryAfterLatestWrites(fixture.root);
  vi.advanceTimersByTime(1_000);
  startTool('removed', 'read');
  delegationTraceStore.finish('owner', 'removed', WAIT_IDENTITY, 'complete', 'Done');
  vi.advanceTimersByTime(1_000);
  await flushLatestWrites();
  expect(fs.existsSync(fixture.root)).toBe(false);
});
