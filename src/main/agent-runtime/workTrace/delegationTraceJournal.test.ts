import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { journalStep, readJournal, readJournalTailHeader, serializeLine, splitBlock } from './delegationTraceJournal';
import type { ConversationWorkBlock } from '@shared/types/conversation';
import type { DelegationTraceHeader } from '@shared/types/delegationTrace';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-delegation-journal-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const header = (revision: number): DelegationTraceHeader => ({
  parentToolCallId: 'call',
  task: 'Inspect',
  taskLength: 7,
  taskAvailable: false,
  invocationAvailable: true,
  profile: 'general',
  mode: 'wait',
  childSessionId: 'child',
  status: 'running',
  startedAt: 1,
  updatedAt: 1,
  total: 1,
  revision,
});

const ref = { protocol: 'test', providerBlockKey: 'text:0', contentIndex: 0 };
const block = (text: string): ConversationWorkBlock => ({
  id: 'loop-0',
  kind: 'llm_turn',
  title: 'LLM turn',
  status: 'running',
  startedAt: 1,
  toolCalls: [{ id: 'read', toolName: 'read_file', status: 'complete', argsPreview: '{"path":"a"}', startedAt: 1 }],
  items: [{ kind: 'text', providerOutputRef: ref, text, status: 'streaming', displayOrder: 1 }],
});

/** The lines one persist of `block(text)` appends after `previous`, as the store writes them. */
function persistLines(text: string, revision: number, previous?: string): string[] {
  const { shape, cells } = splitBlock(block(text));
  const lines = [...cells].map(([cell, value]) =>
    serializeLine(
      previous !== undefined && cell.startsWith('text:')
        ? { kind: 'text', id: 'loop-0', cell, revision, append: value.slice(previous.length) }
        : { kind: 'text', id: 'loop-0', cell, revision, set: value },
    ),
  );
  if (previous === undefined) lines.push(serializeLine({ kind: 'shape', id: 'loop-0', revision, block: shape }));
  lines.push(serializeLine({ kind: 'header', header: header(revision) }));
  return lines;
}

it('reads a journal up to its last whole line and picks up the rest once it lands', async () => {
  const target = path.join(root, 'torn.jsonl');
  const head = [serializeLine({ kind: 'start', header: header(0) }), ...persistLines('Hello', 1)].join('\n') + '\n';
  const tail = persistLines('Hello, world', 2, 'Hello').join('\n') + '\n';
  fs.writeFileSync(target, head + tail.slice(0, 20));
  const first = await readJournal(target, 'call');
  expect(first.size).toBe(Buffer.byteLength(head));
  expect(journalStep(first, 'loop-0')?.block).toEqual(block('Hello'));
  fs.appendFileSync(target, tail.slice(20));
  const second = await readJournal(target, 'call');
  expect(second.failure).toBeNull();
  expect(journalStep(second, 'loop-0')).toEqual({ id: 'loop-0', block: block('Hello, world'), revision: 2 });
});

it('parses a large journal once for concurrent readers without holding the event loop', async () => {
  const target = path.join(root, 'large.jsonl');
  const lines = [serializeLine({ kind: 'start', header: header(0) }), ...persistLines('', 1)];
  let text = '';
  for (let revision = 2; revision < 6_000; revision += 1) {
    const chunk = `${'x'.repeat(500)} `;
    lines.push(serializeLine({ kind: 'text', id: 'loop-0', cell: 'text:large', revision, append: chunk }));
    text += chunk;
  }
  fs.writeFileSync(target, `${lines.join('\n')}\n`);
  let turns = 0;
  let spinning = true;
  const spin = (): void => {
    turns += 1;
    if (spinning) setImmediate(spin);
  };
  setImmediate(spin);
  const [first, second] = await Promise.all([readJournal(target, 'call'), readJournal(target, 'call')]);
  spinning = false;
  expect(second).toBe(first);
  expect(first.cells.get('loop-0')?.get('text:large')).toBe(text);
  expect(turns).toBeGreaterThan(2);
});

it('names the first line that is not this format, or not JSON at all', async () => {
  const earlier = path.join(root, 'earlier.jsonl');
  fs.writeFileSync(
    earlier,
    [
      serializeLine({ kind: 'start', header: header(0) }),
      JSON.stringify({ kind: 'block', step: { id: 'loop-0', block: block('Old'), revision: 1 } }),
    ].join('\n') + '\n',
  );
  expect((await readJournal(earlier, 'call')).failure).toEqual({ code: 'STORAGE_SCHEMA', line: 2 });
  const damaged = path.join(root, 'damaged.jsonl');
  fs.writeFileSync(damaged, '{ not json\n');
  expect((await readJournal(damaged, 'call')).failure).toEqual({ code: 'STORAGE_CORRUPT', line: 1 });
});

it('finds the last header behind a text line longer than its read chunk', () => {
  const target = path.join(root, 'tail.jsonl');
  fs.writeFileSync(
    target,
    [
      serializeLine({ kind: 'start', header: header(0) }),
      serializeLine({ kind: 'header', header: header(4) }),
      serializeLine({ kind: 'text', id: 'loop-0', cell: 'text:long', revision: 5, set: 'y'.repeat(200_000) }),
    ].join('\n') + '\n',
  );
  expect(readJournalTailHeader(target)?.revision).toBe(4);
  expect(readJournalTailHeader(path.join(root, 'missing.jsonl'))).toBeNull();
});
