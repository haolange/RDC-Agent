// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useDelegationTrace } from './useDelegationTrace';
import type { ConversationWorkBlock } from '@shared/types/conversation';
import type {
  DelegationTraceChange,
  DelegationTraceHeader,
  DelegationTracePage,
  DelegationTraceStep,
} from '@shared/types/delegationTrace';

interface PageRequest {
  cursor: number;
  pageSize: number;
  sinceRevision?: number;
}

/** A main process stand-in that pages a record the way DelegationTraceStore.read does. */
function createBackend() {
  const record = { revision: 1, generation: 1, steps: [] as DelegationTraceStep[] };
  let listener: ((event: DelegationTraceChange) => void) | null = null;
  const header = (): DelegationTraceHeader => ({
    parentToolCallId: 'call',
    task: 'Review',
    taskLength: 6,
    taskAvailable: true,
    invocationAvailable: true,
    profile: 'reviewer',
    mode: 'wait',
    executionId: 'exec',
    generation: record.generation,
    childSessionId: 'child',
    status: 'running',
    startedAt: 1,
    updatedAt: record.revision,
    total: record.steps.length,
    revision: record.revision,
  });
  const getDelegationTrace = vi.fn(async (input: PageRequest): Promise<DelegationTracePage> => {
    const since = input.sinceRevision;
    const changed = since === undefined ? record.steps : record.steps.filter((step) => step.revision > since);
    const slice = changed.slice(input.cursor, input.cursor + input.pageSize);
    return {
      header: header(),
      steps: slice,
      nextCursor: input.cursor + slice.length < changed.length ? input.cursor + slice.length : null,
      total: record.steps.length,
      revision: record.revision,
    };
  });
  const block = (id: string, text: string): ConversationWorkBlock =>
    ({ id, kind: 'loop', items: [{ kind: 'text', id: `${id}-text`, text }] }) as unknown as ConversationWorkBlock;
  return {
    getDelegationTrace,
    reads: () => getDelegationTrace.mock.calls.map(([input]) => input),
    api: {
      conversation: { getDelegationTrace },
      events: {
        onDelegationTraceChanged: (callback: (event: DelegationTraceChange) => void) => {
          listener = callback;
          return () => (listener = null);
        },
      },
    },
    /** Writes a step (new or changed) at the next revision and tells the renderer, as a persist does. */
    write(id: string, text: string) {
      record.revision += 1;
      const step = { id, block: block(id, text), revision: record.revision };
      const index = record.steps.findIndex((existing) => existing.id === id);
      if (index >= 0) record.steps[index] = step;
      else record.steps.push(step);
      listener?.({ sessionId: 'session', parentToolCallId: 'call', revision: record.revision, header: header() });
    },
    /** Another execution of the same call starts its own record. */
    restart() {
      record.generation += 1;
      record.steps = [];
      this.write('again', 'Second run');
    },
  };
}

let backend: ReturnType<typeof createBackend>;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const loadingSeen: boolean[] = [];
let latest: ReturnType<typeof useDelegationTrace>;

function Probe({ historyOpen }: { historyOpen: boolean }) {
  latest = useDelegationTrace('session', 'call', historyOpen);
  loadingSeen.push(latest.loading);
  return null;
}

const texts = () => latest.page.steps.map((step) => (step.block.items?.[0] as { text: string }).text);
const render = (historyOpen: boolean) => act(async () => root.render(createElement(Probe, { historyOpen })));
const emit = (action: () => void) => act(async () => action());

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  backend = createBackend();
  Object.assign(window, { electronAPI: backend.api });
  host = document.createElement('div');
  root = createRoot(host);
  loadingSeen.length = 0;
});

afterEach(() => {
  act(() => root.unmount());
  Reflect.deleteProperty(window, 'electronAPI');
});

it('reads nothing while the history is collapsed and takes each new head from its change event', async () => {
  await render(false);
  expect(backend.reads()).toEqual([{ sessionId: 'session', parentToolCallId: 'call', cursor: 0, pageSize: 0 }]);
  for (let index = 0; index < 5; index += 1) await emit(() => backend.write('step', `Thinking ${index}`));
  expect(backend.getDelegationTrace).toHaveBeenCalledTimes(1);
  expect(latest.page.header?.revision).toBe(6);
  expect(latest.page.header?.total).toBe(1);
  expect(latest.headerLoading).toBe(false);
});

it('reads only the changed steps once per change with the history open, without a loading state', async () => {
  backend.write('first', 'Planned');
  await render(true);
  expect(texts()).toEqual(['Planned']);
  backend.getDelegationTrace.mockClear();
  loadingSeen.length = 0;

  await emit(() => backend.write('first', 'Planned the review'));
  await emit(() => backend.write('second', 'Read the file'));
  expect(backend.reads()).toEqual([
    { sessionId: 'session', parentToolCallId: 'call', cursor: 0, pageSize: 120, sinceRevision: 2 },
    { sessionId: 'session', parentToolCallId: 'call', cursor: 0, pageSize: 120, sinceRevision: 3 },
  ]);
  expect(texts()).toEqual(['Planned the review', 'Read the file']);
  expect(loadingSeen).not.toContain(true);
});

it('catches up with one read when the history opens again, and follows a change made during a read with one more', async () => {
  await render(true);
  await render(false);
  await emit(() => backend.write('first', 'Changed while collapsed'));
  await emit(() => backend.write('second', 'Also while collapsed'));
  backend.getDelegationTrace.mockClear();
  await render(true);
  expect(backend.reads()).toEqual([
    { sessionId: 'session', parentToolCallId: 'call', cursor: 0, pageSize: 120, sinceRevision: 1 },
  ]);
  expect(texts()).toEqual(['Changed while collapsed', 'Also while collapsed']);

  backend.getDelegationTrace.mockClear();
  let release!: () => void;
  const answered = backend.getDelegationTrace.getMockImplementation()!;
  backend.getDelegationTrace.mockImplementationOnce(
    (input) => new Promise((resolve) => (release = () => resolve(answered(input)))),
  );
  await emit(() => backend.write('third', 'Slow read'));
  await emit(() => backend.write('fourth', 'Arrived meanwhile'));
  await emit(() => backend.write('fourth', 'Arrived meanwhile, then grew'));
  await emit(() => release());
  expect(backend.getDelegationTrace).toHaveBeenCalledTimes(2);
  expect(texts()).toEqual([
    'Changed while collapsed',
    'Also while collapsed',
    'Slow read',
    'Arrived meanwhile, then grew',
  ]);
});

it('starts over for another execution of the same call', async () => {
  backend.write('first', 'First run');
  await render(true);
  await emit(() => backend.restart());
  expect(latest.page.header?.generation).toBe(2);
  expect(texts()).toEqual(['Second run']);
  expect(backend.reads().at(-1)).toEqual({ sessionId: 'session', parentToolCallId: 'call', cursor: 0, pageSize: 40 });
});

it('limits concurrent header reads to 4 and reuses cached headers for settled delegations', async () => {
  let active = 0;
  let maxActive = 0;
  const resolvers: Array<() => void> = [];
  const calls: string[] = [];

  const getDelegationTrace = vi.fn(
    (input: { sessionId: string; parentToolCallId: string; cursor: number; pageSize: number }) => {
      calls.push(input.parentToolCallId);
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<DelegationTracePage>((resolve) => {
        resolvers.push(() => {
          active -= 1;
          resolve({
            header: {
              parentToolCallId: input.parentToolCallId,
              task: 'Done',
              taskLength: 4,
              taskAvailable: true,
              invocationAvailable: true,
              profile: 'reviewer',
              mode: 'wait',
              executionId: `exec-${input.parentToolCallId}`,
              generation: 1,
              childSessionId: `child-${input.parentToolCallId}`,
              status: 'complete',
              startedAt: 1,
              updatedAt: 2,
              total: 1,
              revision: 1,
            },
            steps: [],
            nextCursor: null,
            total: 1,
            revision: 1,
          });
        });
      });
    },
  );

  Object.assign(window, {
    electronAPI: {
      conversation: { getDelegationTrace },
      events: { onDelegationTraceChanged: () => () => undefined },
    },
  });

  function ManyCards({ ids }: { ids: string[] }) {
    return createElement(
      'div',
      null,
      ids.map((id) => createElement(CardProbe, { key: id, id })),
    );
  }
  function CardProbe({ id }: { id: string }) {
    const state = useDelegationTrace('session-many', id, false);
    return createElement('span', { 'data-call': id }, state.page.header?.status ?? 'loading');
  }

  const ids = Array.from({ length: 10 }, (_, index) => `call-${index}`);
  await act(async () => root.render(createElement(ManyCards, { ids })));
  expect(maxActive).toBeLessThanOrEqual(4);
  expect(calls).toHaveLength(4);

  while (resolvers.length > 0) {
    const batch = resolvers.splice(0, resolvers.length);
    await act(async () => {
      for (const finish of batch) finish();
    });
  }
  expect(maxActive).toBe(4);
  expect(calls).toHaveLength(10);

  getDelegationTrace.mockClear();
  await act(async () => root.render(createElement(ManyCards, { ids: [] })));
  await act(async () => root.render(createElement(ManyCards, { ids })));
  expect(getDelegationTrace).not.toHaveBeenCalled();
});
