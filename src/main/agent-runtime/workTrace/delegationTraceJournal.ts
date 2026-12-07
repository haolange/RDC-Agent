import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { z, type ZodType } from 'zod';
import { DelegationTraceHeaderSchema } from '@shared/types/delegationTrace';
import { storageCounters } from '../../runtime/storageCounters';
import { providerOutputRefKey } from '../../sessions/store/StoredWorkTrace';
import type { ConversationLoopItem, ConversationToolCall, ConversationWorkBlock } from '@shared/types/conversation';
import type { DelegationTraceHeader, DelegationTraceStep } from '@shared/types/delegationTrace';

/**
 * A delegation's journal: one JSONL file per delegated call, appended while the child runs and never rewritten.
 *
 * A work block is stored as its shape plus its text cells. The shape is the block with every long text replaced by
 * an empty placeholder (a text item's `text`, a thinking item's `thinking.text`, a tool call's `argsPreview` and
 * `resultPreview`); a placeholder that is present says the cell exists, an absent one that it does not. A cell line
 * appends to the stored text when the new text extends it and replaces it otherwise, so a streaming answer costs its
 * new characters, not the whole block again. One persist appends, in one write, the cell lines first, then the shape
 * lines, then a `header` line: a torn tail leaves at most cells whose shape never landed, which no reader shows.
 *
 * Lines: `start` (the first header), `header`, `shape {id, revision, block}`, `text {id, cell, revision, append|set}`.
 * A journal holding any other line, such as the `block` lines of the earlier whole-block format, fails the schema;
 * the reader names the file and line and leaves the file as it is.
 */
export type JournalLine =
  | { kind: 'start'; header: DelegationTraceHeader }
  | { kind: 'header'; header: DelegationTraceHeader }
  | { kind: 'shape'; id: string; revision: number; block: ConversationWorkBlock }
  | { kind: 'text'; id: string; cell: string; revision: number; append: string }
  | { kind: 'text'; id: string; cell: string; revision: number; set: string };

const ShapeBlockSchema = z.custom<ConversationWorkBlock>(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Array.isArray((value as { toolCalls?: unknown }).toolCalls),
);
const JournalLineSchema: ZodType<JournalLine> = z.union([
  z.object({ kind: z.literal('start'), header: DelegationTraceHeaderSchema }).strict(),
  z.object({ kind: z.literal('header'), header: DelegationTraceHeaderSchema }).strict(),
  z.object({ kind: z.literal('shape'), id: z.string(), revision: z.number(), block: ShapeBlockSchema }).strict(),
  z
    .object({ kind: z.literal('text'), id: z.string(), cell: z.string(), revision: z.number(), append: z.string() })
    .strict(),
  z
    .object({ kind: z.literal('text'), id: z.string(), cell: z.string(), revision: z.number(), set: z.string() })
    .strict(),
]);

/** A block split for storage: its shape, the shape's serialization (to tell a changed shape) and its text cells. */
export interface StoredBlockParts {
  shape: ConversationWorkBlock;
  shapeJson: string;
  cells: Map<string, string>;
}

function splitItem(item: ConversationLoopItem, cells: Map<string, string>): ConversationLoopItem {
  const key = providerOutputRefKey(item.providerOutputRef);
  if (item.kind === 'text') {
    cells.set(`text:${key}`, item.text);
    return { ...item, text: '' };
  }
  if (item.thinking.text === undefined) return item;
  cells.set(`thinking:${key}`, item.thinking.text);
  return { ...item, thinking: { ...item.thinking, text: '' } };
}

function splitToolCall(call: ConversationToolCall, cells: Map<string, string>): ConversationToolCall {
  if (call.argsPreview === undefined && call.resultPreview === undefined) return call;
  const shape = { ...call };
  if (call.argsPreview !== undefined) {
    cells.set(`args:${call.id}`, call.argsPreview);
    shape.argsPreview = '';
  }
  if (call.resultPreview !== undefined) {
    cells.set(`result:${call.id}`, call.resultPreview);
    shape.resultPreview = '';
  }
  return shape;
}

export function splitBlock(block: ConversationWorkBlock): StoredBlockParts {
  const cells = new Map<string, string>();
  const shape: ConversationWorkBlock = {
    ...block,
    ...(block.items ? { items: block.items.map((item) => splitItem(item, cells)) } : {}),
    toolCalls: block.toolCalls.map((call) => splitToolCall(call, cells)),
  };
  return { shape, shapeJson: JSON.stringify(shape), cells };
}

/** The block a shape and its cells describe; null when a placeholder has no cell, which only a damaged file holds. */
export function assembleBlock(
  shape: ConversationWorkBlock,
  cells: ReadonlyMap<string, string> | undefined,
): ConversationWorkBlock | null {
  const missing: string[] = [];
  const cell = (key: string): string => {
    const text = cells?.get(key);
    if (text === undefined) missing.push(key);
    return text ?? '';
  };
  const items = shape.items?.map((item): ConversationLoopItem => {
    const key = providerOutputRefKey(item.providerOutputRef);
    if (item.kind === 'text') return { ...item, text: cell(`text:${key}`) };
    if (item.thinking.text === undefined) return item;
    return { ...item, thinking: { ...item.thinking, text: cell(`thinking:${key}`) } };
  });
  const toolCalls = shape.toolCalls.map((call) => ({
    ...call,
    ...(call.argsPreview === undefined ? {} : { argsPreview: cell(`args:${call.id}`) }),
    ...(call.resultPreview === undefined ? {} : { resultPreview: cell(`result:${call.id}`) }),
  }));
  const block: ConversationWorkBlock = { ...shape, ...(items ? { items } : {}), toolCalls };
  return missing.length === 0 ? block : null;
}

export function serializeLine(line: JournalLine): string {
  return JSON.stringify(line);
}

function writeLines(target: string, lines: readonly string[], flag: 'a' | 'w'): number {
  const text = `${lines.join('\n')}\n`;
  const bytes = Buffer.byteLength(text);
  fs.writeFileSync(target, text, { encoding: 'utf8', flag });
  storageCounters.append(bytes, false);
  return bytes;
}

/**
 * Starts a journal with its `start` line. Only a call with no stored header starts one, so whatever the file held
 * (the torn first line of a start that crashed) is no record and is replaced.
 */
export function createJournal(target: string, start: string): number {
  return writeLines(target, [start], 'w');
}

/** Appends whole lines to a journal whose directory exists; a journal is never created by a late write. */
export function appendJournal(target: string, lines: readonly string[]): number {
  return writeLines(target, lines, 'a');
}

interface JournalStep {
  shape: ConversationWorkBlock;
  revision: number;
}

/** What a journal holds, as far as its last complete line. */
export interface ParsedJournal {
  /** Bytes read, up to and including the last newline; a torn final line is read again next time. */
  size: number;
  lines: number;
  /** The last `start` or `header` line. */
  header: DelegationTraceHeader | null;
  order: string[];
  steps: Map<string, JournalStep>;
  cells: Map<string, Map<string, string>>;
  /** The highest revision any line carries. */
  revision: number;
  /** A header naming another call: the file is not this call's journal. */
  foreign: boolean;
  /** The first line that is not JSON (`STORAGE_CORRUPT`) or not a line of this format (`STORAGE_SCHEMA`). */
  failure: { code: 'STORAGE_SCHEMA' | 'STORAGE_CORRUPT'; line: number } | null;
}

export function emptyJournal(): ParsedJournal {
  return {
    size: 0,
    lines: 0,
    header: null,
    order: [],
    steps: new Map(),
    cells: new Map(),
    revision: 0,
    foreign: false,
    failure: null,
  };
}

function parseLine(text: string): JournalLine | 'STORAGE_SCHEMA' | 'STORAGE_CORRUPT' {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return 'STORAGE_CORRUPT';
  }
  const parsed = JournalLineSchema.safeParse(value);
  return parsed.success ? parsed.data : 'STORAGE_SCHEMA';
}

export function applyJournalLine(journal: ParsedJournal, line: JournalLine, callId: string): void {
  if (line.kind === 'start' || line.kind === 'header') {
    if (line.header.parentToolCallId !== callId) journal.foreign = true;
    journal.header = line.header;
    journal.revision = Math.max(journal.revision, line.header.revision);
    return;
  }
  journal.revision = Math.max(journal.revision, line.revision);
  if (line.kind === 'shape') {
    if (!journal.steps.has(line.id)) journal.order.push(line.id);
    journal.steps.set(line.id, { shape: line.block, revision: line.revision });
    return;
  }
  let cells = journal.cells.get(line.id);
  if (!cells) {
    cells = new Map();
    journal.cells.set(line.id, cells);
  }
  cells.set(line.cell, 'append' in line ? (cells.get(line.cell) ?? '') + line.append : line.set);
  const step = journal.steps.get(line.id);
  if (step) step.revision = Math.max(step.revision, line.revision);
}

function applyText(journal: ParsedJournal, text: string, callId: string): void {
  for (const raw of text.split('\n')) {
    if (!raw) continue;
    journal.lines += 1;
    const line = parseLine(raw);
    if (typeof line === 'string') journal.failure ??= { code: line, line: journal.lines };
    else applyJournalLine(journal, line, callId);
  }
}

/** The step of one stored block, or null when its cells are incomplete. */
export function journalStep(journal: ParsedJournal, id: string): DelegationTraceStep | null {
  const step = journal.steps.get(id);
  if (!step) return null;
  const block = assembleBlock(step.shape, journal.cells.get(id));
  return block ? { id, block, revision: step.revision } : null;
}

const READ_CHUNK_BYTES = 1024 * 1024;
const JOURNALS_KEPT = 32;
const journals = new Map<string, ParsedJournal>();
const reading = new Map<string, Promise<ParsedJournal>>();

/** Reads the bytes appended since `journal.size`, a megabyte at a time, letting the event loop run between chunks. */
async function extendJournal(target: string, journal: ParsedJournal, callId: string, size: number): Promise<void> {
  const handle = await fs.promises.open(target, 'r');
  try {
    let offset = journal.size;
    let carry = Buffer.alloc(0);
    while (offset < size) {
      const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, size - offset));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      const chunk =
        carry.length > 0 ? Buffer.concat([carry, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
      const lastNewline = chunk.lastIndexOf(0x0a);
      if (lastNewline < 0) {
        carry = chunk;
        continue;
      }
      applyText(journal, chunk.subarray(0, lastNewline + 1).toString('utf8'), callId);
      carry = chunk.subarray(lastNewline + 1);
      journal.size = offset - carry.length;
      if (offset < size) await yieldToEventLoop();
    }
  } finally {
    await handle.close();
  }
}

async function refreshJournal(target: string, callId: string): Promise<ParsedJournal> {
  const { size } = await fs.promises.stat(target);
  let journal = journals.get(target);
  if (!journal || size < journal.size) journal = emptyJournal();
  if (size > journal.size) await extendJournal(target, journal, callId, size);
  journals.delete(target);
  journals.set(target, journal);
  if (journals.size > JOURNALS_KEPT) journals.delete(journals.keys().next().value!);
  return journal;
}

/** The journal as far as it is written; concurrent reads of one journal share one read. */
export function readJournal(target: string, callId: string): Promise<ParsedJournal> {
  const inFlight = reading.get(target);
  if (inFlight) return inFlight;
  const read = refreshJournal(target, callId).finally(() => reading.delete(target));
  reading.set(target, read);
  return read;
}

/** Hands a journal this process just finished writing to the readers, so they need not read the file back. */
export function rememberJournal(target: string, journal: ParsedJournal): void {
  journals.delete(target);
  journals.set(target, journal);
  if (journals.size > JOURNALS_KEPT) journals.delete(journals.keys().next().value!);
}

/** Forgets the journals under a directory that is being deleted. */
export function forgetJournals(directory: string): void {
  const prefix = `${directory}${path.sep}`;
  for (const target of journals.keys()) if (target.startsWith(prefix)) journals.delete(target);
}

const TAIL_CHUNK_BYTES = 64 * 1024;

/**
 * The last header a journal holds, read backwards from its end; a persist always ends with one, so this reads little.
 * Lines that are torn or not headers are passed over. Null when the journal is missing or holds no header.
 */
export function readJournalTailHeader(target: string): DelegationTraceHeader | null {
  let descriptor: number;
  try {
    descriptor = fs.openSync(target, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    let end = fs.fstatSync(descriptor).size;
    let carry = Buffer.alloc(0);
    while (end > 0) {
      const start = Math.max(0, end - TAIL_CHUNK_BYTES);
      const buffer = Buffer.allocUnsafe(end - start);
      fs.readSync(descriptor, buffer, 0, buffer.length, start);
      const chunk = carry.length > 0 ? Buffer.concat([buffer, carry]) : buffer;
      end = start;
      // The first segment may continue in the bytes before `start`; it is completed by the next chunk. A chunk with
      // no newline at all lies inside one long cell line, which is no header.
      const firstNewline = start === 0 ? -1 : chunk.indexOf(0x0a);
      if (start > 0 && firstNewline < 0) {
        carry = Buffer.alloc(0);
        continue;
      }
      const lines = chunk
        .subarray(firstNewline + 1)
        .toString('utf8')
        .split('\n');
      for (const text of lines.reverse()) {
        const line = text ? parseLine(text) : null;
        if (line && typeof line !== 'string' && (line.kind === 'header' || line.kind === 'start')) return line.header;
      }
      carry = chunk.subarray(0, firstNewline + 1);
    }
    return null;
  } finally {
    fs.closeSync(descriptor);
  }
}
