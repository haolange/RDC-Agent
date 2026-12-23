import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { delegationTextPreview as preview } from '@shared/utils/delegationTextPreview';
import { AppError } from '@shared/errors/appError';
import { DelegationTraceHeaderSchema } from '@shared/types/delegationTrace';
import { sessionRecordStore } from '../../sessions/store/sessionStores';
import { workflowProjectionPublisher } from '../orchestration/WorkflowProjectionPublisher';
import { parseJsonWith, readValidatedSync, writeFileAtomicLatest } from '../../runtime/atomicFile';
import { mainThreadHealth } from '../../runtime/mainThreadHealth';
import { runtimeLogService } from '../../runtime/RuntimeLogService';
import { storageCounters } from '../../runtime/storageCounters';
import { STREAM_PERSIST_INTERVAL_MS } from '../../runtime/streamPersistInterval';
import { safeDelegationText as safeText } from './DelegationTraceText';
import { finalizeTrace } from './ConversationWorkTrace';
import {
  createDelegatedProjectionState,
  projectDelegatedEvent,
  type DelegatedProjectionState,
} from './DelegatedWorkProjection';
import {
  appendJournal,
  createJournal,
  emptyJournal,
  forgetJournals,
  journalStep,
  readJournal,
  readJournalTailHeader,
  rememberJournal,
  serializeLine,
  splitBlock,
  type ParsedJournal,
} from './delegationTraceJournal';
import {
  foldStreamEvent,
  foldsInto,
  isStreamEvent,
  streamChangesTrace,
  type StreamEvent,
} from './delegationTraceStream';
import type { ConversationWorkBlock, ConversationWorkTrace } from '@shared/types/conversation';
import type {
  DelegationContentKind,
  DelegationContentPage,
  DelegationTraceChange,
  DelegationTraceHeader,
  DelegationTracePage,
  DelegationTraceStep,
} from '@shared/types/delegationTrace';
import type { AgentEvent } from '@shared/types/agentRuntime';
import type { DelegationCapsule } from '../orchestration/delegationCapsule';

/**
 * A delegated call's record: the journal (`delegationTraceJournal.ts`), a head beside it, and the long bodies.
 *
 * While the child runs, its events are projected in memory and persisted at the stream pace: deltas of one provider
 * block fold until the next persist (`delegationTraceStream.ts`), at most `STREAM_PERSIST_INTERVAL_MS` apart; any
 * other event persists once the current burst of events is handled. A persist appends what changed since the last one,
 * in one write, and tells the renderer at most twice a second, with the head in the notice. The head file is written
 * only when the record's lifecycle changes (start, task, route, execution status, finish, parent receipt), as a
 * latest-only write: the journal ends every persist with a header line, so the head is a shortcut, not the truth. A
 * crash between persists loses at most one interval of output; the record reads back as the prefix that was written.
 */

interface PersistedBlock {
  /** The projection's block as last persisted; the projection copies any block it changes, so identity tells. */
  block: ConversationWorkBlock;
  revision: number;
  shape: ConversationWorkBlock;
  shapeJson: string;
  cells: Map<string, string>;
}

interface WriteCounts {
  appendBytes: number;
  lines: number;
  persists: number;
  headWrites: number;
  publishes: number;
}

interface ActiveTrace {
  sessionId: string;
  identity: string;
  target: string;
  header: DelegationTraceHeader;
  projection: DelegatedProjectionState;
  persisted: Map<string, PersistedBlock>;
  toolReceipts: Set<string>;
  order: string[];
  /** Folded deltas of one provider block, not yet projected. */
  pending: StreamEvent | null;
  streamTimer: NodeJS.Timeout | null;
  persistSoon: NodeJS.Immediate | null;
  publishTimer: NodeJS.Timeout | null;
  publishedAt: number;
  startedAt: number;
  counts: WriteCounts;
}

type CellChange = { cell: string; append: string } | { cell: string; set: string };
type HeaderPatch = Partial<Omit<DelegationTraceHeader, 'revision' | 'total' | 'updatedAt'>>;
type ExecutionStatus = NonNullable<DelegationTraceHeader['executionStatus']>;

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const PAGE_BYTES = 32_000;
const MAX_PAGE_STEPS = 120;
/** Change notices of a running delegation leave at most twice a second; lifecycle changes leave at once. */
const PUBLISH_INTERVAL_MS = 500;
const EMPTY_PAGE: DelegationTracePage = { header: null, steps: [], nextCursor: null, total: 0, revision: 0 };
const TERMINAL_EXECUTION: ReadonlySet<string> = new Set([
  'completed',
  'partial',
  'blocked',
  'failed',
  'cancelled',
  'interrupted',
]);
const LIVE_EXECUTION: ReadonlySet<string> = new Set(['queued', 'running', 'waiting', 'cancelling']);

const active = new Map<string, ActiveTrace>();
const activeExecutions = new Set<string>();

function key(sessionId: string, callId: string): string {
  return `${sessionId}\u0000${callId}`;
}
function identity(header: Pick<DelegationTraceHeader, 'childSessionId' | 'executionId' | 'generation'>): string {
  return `${header.childSessionId}\u0000${header.executionId ?? ''}\u0000${header.generation ?? ''}`;
}
function hashed(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
/** The journal of a call in a session that exists; the session's location is cached by the record store. */
function locate(sessionId: string, callId: string): string | null {
  const location = sessionRecordStore.findSessionLocation(sessionId);
  return location ? path.join(location.sessionPath, 'delegations', `${hashed(callId)}.jsonl`) : null;
}
function headLocation(target: string): string {
  return `${target}.head.json`;
}
function bodyDirectory(target: string): string {
  return path.join(path.dirname(target), 'bodies');
}
function bodyLocation(target: string, kind: DelegationContentKind, stepId?: string): string {
  const name = hashed(`${kind}\u0000${stepId ?? ''}`);
  return path.join(bodyDirectory(target), `${path.basename(target, '.jsonl')}-${name}.txt`);
}
function writeBody(target: string, kind: DelegationContentKind, text: string, stepId?: string): boolean {
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) return false;
  const file = bodyLocation(target, kind, stepId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return true;
}
function parseHead(value: unknown): DelegationTraceHeader {
  return DelegationTraceHeaderSchema.parse(value);
}

/**
 * The newest stored head of a record that is not running here: the head file, or the journal's last header when a
 * persist landed after the head was last written. Null when there is no record.
 */
function storedHeader(target: string, callId: string): DelegationTraceHeader | null {
  const header = newestStoredHeader(target);
  if (header && header.parentToolCallId !== callId) throw new AppError('DELEGATION_TRACE_ID_MISMATCH');
  return header;
}

function newestStoredHeader(target: string): DelegationTraceHeader | null {
  const head = readValidatedSync(headLocation(target), parseJsonWith(parseHead));
  const tail = readJournalTailHeader(target);
  return head && (!tail || head.revision >= tail.revision) ? head : tail;
}

/** A record left running by an earlier process reads as interrupted. */
function currentHeader(sessionId: string, header: DelegationTraceHeader): DelegationTraceHeader {
  const ownerKey = key(sessionId, header.parentToolCallId);
  const executionLive = header.executionStatus !== undefined && LIVE_EXECUTION.has(header.executionStatus);
  const orphaned =
    (header.mode === 'background' && executionLive && !activeExecutions.has(ownerKey)) ||
    (header.status === 'running' && !active.has(ownerKey) && !activeExecutions.has(ownerKey));
  if (!orphaned) return header;
  return {
    ...header,
    status: 'interrupted',
    executionStatus: header.mode === 'background' ? 'interrupted' : undefined,
    completedAt: header.updatedAt,
  };
}

function sendChange(sessionId: string, header: DelegationTraceHeader): void {
  const change: DelegationTraceChange = {
    sessionId,
    parentToolCallId: header.parentToolCallId,
    revision: header.revision,
    header: { ...currentHeader(sessionId, header) },
  };
  workflowProjectionPublisher.publish('conversation:delegationChanged', change);
}

function publish(record: ActiveTrace, now: boolean): void {
  const elapsed = Date.now() - record.publishedAt;
  if (now || elapsed >= PUBLISH_INTERVAL_MS) {
    if (record.publishTimer) clearTimeout(record.publishTimer);
    record.publishTimer = null;
    record.publishedAt = Date.now();
    record.counts.publishes += 1;
    sendChange(record.sessionId, record.header);
    return;
  }
  record.publishTimer ??= setTimeout(() => publish(record, true), PUBLISH_INTERVAL_MS - elapsed).unref();
}

function writeHead(record: ActiveTrace): void {
  writeFileAtomicLatest(headLocation(record.target), JSON.stringify(record.header));
  record.counts.headWrites += 1;
}

function latestAction(
  trace: ConversationWorkTrace,
): Pick<DelegationTraceHeader, 'latestAction' | 'latestActionStatus'> {
  const tools = trace.blocks.flatMap((block) => block.toolCalls);
  const tool = tools.findLast((item) => item.status === 'running' || item.status === 'pending') ?? tools.at(-1);
  return { latestAction: tool?.toolName, latestActionStatus: tool?.status };
}

function changedCells(
  previous: ReadonlyMap<string, string> | undefined,
  cells: ReadonlyMap<string, string>,
): CellChange[] {
  const changes: CellChange[] = [];
  for (const [cell, text] of cells) {
    const stored = previous?.get(cell);
    if (stored === text) continue;
    changes.push(
      stored !== undefined && text.startsWith(stored)
        ? { cell, append: text.slice(stored.length) }
        : { cell, set: text },
    );
  }
  return changes;
}

interface PersistPlan {
  textLines: string[];
  shapeLines: string[];
  blocks: Array<{ id: string; persisted: PersistedBlock }>;
  revision: number;
}

/** The lines that bring the journal to the projection; a changed block takes the next revision. */
function planPersist(record: ActiveTrace): PersistPlan {
  const plan: PersistPlan = { textLines: [], shapeLines: [], blocks: [], revision: record.header.revision };
  for (const block of record.projection.trace.blocks) {
    const previous = record.persisted.get(block.id);
    if (previous?.block === block) continue;
    const parts = splitBlock(block);
    const changes = changedCells(previous?.cells, parts.cells);
    const shapeChanged = previous?.shapeJson !== parts.shapeJson;
    if (previous && !shapeChanged && changes.length === 0) {
      previous.block = block;
      continue;
    }
    const revision = (plan.revision += 1);
    for (const change of changes) {
      plan.textLines.push(serializeLine({ kind: 'text', id: block.id, revision, ...change }));
    }
    if (shapeChanged)
      plan.shapeLines.push(serializeLine({ kind: 'shape', id: block.id, revision, block: parts.shape }));
    plan.blocks.push({ id: block.id, persisted: { block, revision, ...parts } });
  }
  return plan;
}

/**
 * Appends what changed, then a header line, in one write; nothing is taken as written until the append returns. A
 * lifecycle change (`patch`) always writes, takes a revision of its own, writes the head and is told at once.
 */
function persist(record: ActiveTrace, patch?: HeaderPatch): void {
  mainThreadHealth.track('delegationTrace.persist', () => {
    const plan = planPersist(record);
    if (!patch && plan.blocks.length === 0) return;
    const fresh = plan.blocks.filter(({ id }) => !record.persisted.has(id)).length;
    const header: DelegationTraceHeader = {
      ...record.header,
      ...patch,
      ...latestAction(record.projection.trace),
      total: record.persisted.size + fresh,
      revision: plan.revision + (patch ? 1 : 0),
      updatedAt: Date.now(),
    };
    const lines = [...plan.textLines, ...plan.shapeLines, serializeLine({ kind: 'header', header })];
    record.counts.appendBytes += appendJournal(record.target, lines);
    record.counts.lines += lines.length;
    record.counts.persists += 1;
    record.header = header;
    for (const { id, persisted } of plan.blocks) {
      if (!record.persisted.has(id)) record.order.push(id);
      record.persisted.set(id, persisted);
    }
    if (patch) writeHead(record);
    publish(record, Boolean(patch));
  });
}

function cancelTimers(record: ActiveTrace): void {
  if (record.streamTimer) clearTimeout(record.streamTimer);
  if (record.persistSoon) clearImmediate(record.persistSoon);
  record.streamTimer = null;
  record.persistSoon = null;
}

function projectPending(record: ActiveTrace): void {
  const event = record.pending;
  if (!event) return;
  record.pending = null;
  record.projection = projectDelegatedEvent(record.projection, event);
}

/** Projects what is queued and persists it with an optional lifecycle change. */
function settle(record: ActiveTrace, patch?: HeaderPatch): void {
  cancelTimers(record);
  projectPending(record);
  persist(record, patch);
}

/** A timer's persist: nothing awaits it, so a failure goes to the runtime log and the next persist tries again. */
function settleLater(record: ActiveTrace): void {
  try {
    settle(record);
  } catch (error) {
    runtimeLogService.log({
      scope: 'session',
      namespace: 'agent',
      severity: 'error',
      title: 'Delegation trace not saved',
      summary: error instanceof Error ? error.message : String(error),
      sessionId: record.sessionId,
      raw: { parentToolCallId: record.header.parentToolCallId },
    });
  }
}

function queueStream(record: ActiveTrace, event: StreamEvent): void {
  if (record.pending && !foldsInto(record.pending, event)) projectPending(record);
  record.pending = record.pending ? foldStreamEvent(record.pending, event) : event;
  record.streamTimer ??= setTimeout(() => settleLater(record), STREAM_PERSIST_INTERVAL_MS).unref();
}

function owned(sessionId: string, callId: string, childIdentity: string): ActiveTrace | null {
  const record = active.get(key(sessionId, callId));
  return record?.identity === childIdentity ? record : null;
}

type StartInput = Omit<
  DelegationTraceHeader,
  'total' | 'revision' | 'updatedAt' | 'taskAvailable' | 'taskLength' | 'invocationAvailable'
> & { invocation: string };

function initialHeader(target: string, input: StartInput): DelegationTraceHeader {
  const { invocation, ...facts } = input;
  const task = safeText(input.task);
  return {
    ...facts,
    task: preview(task),
    taskLength: task.length,
    taskAvailable: false,
    ...(input.mode === 'background' ? { executionStatus: 'running' as const } : {}),
    invocationAvailable: writeBody(target, 'invocation', safeText(JSON.parse(invocation) as unknown)),
    total: 0,
    revision: 0,
    updatedAt: Date.now(),
  };
}

function createRecord(sessionId: string, target: string, header: DelegationTraceHeader): ActiveTrace {
  return {
    sessionId,
    identity: identity(header),
    target,
    header,
    projection: createDelegatedProjectionState(),
    persisted: new Map(),
    toolReceipts: new Set(),
    order: [],
    pending: null,
    streamTimer: null,
    persistSoon: null,
    publishTimer: null,
    publishedAt: 0,
    startedAt: Date.now(),
    counts: { appendBytes: 0, lines: 0, persists: 0, headWrites: 0, publishes: 0 },
  };
}

function settledAs(status: DelegationTraceHeader['status']): 'complete' | 'error' | 'stopped' {
  if (status === 'complete') return 'complete';
  return status === 'failed' || status === 'interrupted' ? 'error' : 'stopped';
}

/** The journal a finished record wrote, handed to the readers so the first read needs no file. */
function journalOf(record: ActiveTrace): ParsedJournal {
  const journal = emptyJournal();
  journal.size = record.counts.appendBytes;
  journal.lines = record.counts.lines;
  journal.header = record.header;
  journal.order = record.order;
  journal.revision = record.header.revision;
  for (const [id, persisted] of record.persisted) {
    journal.steps.set(id, { shape: persisted.shape, revision: persisted.revision });
    journal.cells.set(id, persisted.cells);
  }
  return journal;
}

function recordFinished(record: ActiveTrace): void {
  let contentBytes = 0;
  for (const persisted of record.persisted.values()) {
    contentBytes += Buffer.byteLength(persisted.shapeJson);
    for (const text of persisted.cells.values()) contentBytes += Buffer.byteLength(text);
  }
  storageCounters.delegationFinished({
    finishedAt: Date.now(),
    durationMs: Date.now() - record.startedAt,
    appendBytes: record.counts.appendBytes,
    contentBytes,
    persists: record.counts.persists,
    headWrites: record.counts.headWrites,
    publishes: record.counts.publishes,
  });
}

/** A lifecycle change of a record that is not running here: a header line, the head and a notice. */
function writeStored(sessionId: string, target: string, header: DelegationTraceHeader, patch: HeaderPatch): void {
  const next: DelegationTraceHeader = { ...header, ...patch, revision: header.revision + 1, updatedAt: Date.now() };
  appendJournal(target, [serializeLine({ kind: 'header', header: next })]);
  writeFileAtomicLatest(headLocation(target), JSON.stringify(next));
  sendChange(sessionId, next);
}

function executionPatch(header: DelegationTraceHeader, status: ExecutionStatus): HeaderPatch | null {
  if (header.mode !== 'background' || header.executionStatus === status) return null;
  if (header.executionStatus !== undefined && TERMINAL_EXECUTION.has(header.executionStatus)) return null;
  return { executionStatus: status, ...(TERMINAL_EXECUTION.has(status) ? { completedAt: Date.now() } : {}) };
}

interface StepSource {
  order: readonly string[];
  revisionOf(id: string): number;
  stepOf(id: string): DelegationTraceStep | null;
  hasToolReceipt(id: string): boolean;
  total: number;
  revision: number;
}

interface PageRequest {
  cursor: number;
  pageSize: number;
  sinceRevision?: number;
}

/** A record whose writer is gone shows its open blocks as ended. */
function settledStep(step: DelegationTraceStep, header: DelegationTraceHeader): DelegationTraceStep {
  if (header.status !== 'interrupted') return step;
  const settled = finalizeTrace(
    { status: 'running', blocks: [step.block], updatedAt: header.updatedAt },
    'error',
    undefined,
    header.completedAt,
  );
  return { ...step, block: settled.blocks[0]! };
}

function projectToolReceipts(step: DelegationTraceStep, source: StepSource): DelegationTraceStep {
  const toolCalls = step.block.toolCalls.map((call) =>
    (call.status === 'complete' || call.status === 'error') && source.hasToolReceipt(call.id)
      ? { ...call, delegatedReceiptAvailable: true as const }
      : call,
  );
  return { ...step, block: { ...step.block, toolCalls } };
}

function pageOf(header: DelegationTraceHeader, source: StepSource, request: PageRequest): DelegationTracePage {
  const since = request.sinceRevision;
  const ids = since === undefined ? source.order : source.order.filter((id) => source.revisionOf(id) > since);
  const offset = Math.max(0, request.cursor);
  const slice = ids.slice(offset, offset + Math.min(request.pageSize, MAX_PAGE_STEPS));
  const steps: DelegationTraceStep[] = [];
  for (const id of slice) {
    const step = source.stepOf(id);
    if (step) steps.push(projectToolReceipts(settledStep(step, header), source));
  }
  return {
    header,
    steps,
    nextCursor: offset + slice.length < ids.length ? offset + slice.length : null,
    total: source.total,
    revision: source.revision,
  };
}

function activeSource(record: ActiveTrace): StepSource {
  return {
    order: record.order,
    revisionOf: (id) => record.persisted.get(id)!.revision,
    hasToolReceipt: (id) => record.toolReceipts.has(id),
    stepOf: (id) => {
      const persisted = record.persisted.get(id)!;
      return { id, block: persisted.block, revision: persisted.revision };
    },
    total: record.persisted.size,
    revision: record.header.revision,
  };
}

async function journalSource(
  journal: ParsedJournal,
  header: DelegationTraceHeader,
  target: string,
): Promise<StepSource> {
  const entries = await fs.promises.readdir(bodyDirectory(target), { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  });
  const bodyFiles = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
  return {
    order: journal.order,
    revisionOf: (id) => journal.steps.get(id)!.revision,
    stepOf: (id) => journalStep(journal, id),
    hasToolReceipt: (id) => bodyFiles.has(path.basename(bodyLocation(target, 'tool_receipt', id))),
    total: journal.order.length,
    revision: Math.max(journal.revision, header.revision),
  };
}

async function storedPage(
  sessionId: string,
  callId: string,
  target: string,
  request: PageRequest,
): Promise<DelegationTracePage> {
  const stored = storedHeader(target, callId);
  if (!stored) return { ...EMPTY_PAGE, error: 'DELEGATION_TRACE_UNAVAILABLE' };
  const header = currentHeader(sessionId, stored);
  if (request.pageSize === 0)
    return { header, steps: [], nextCursor: null, total: header.total, revision: header.revision };
  const journal = await readJournal(target, callId);
  if (journal.failure) {
    return { ...EMPTY_PAGE, error: journal.failure.code, errorDetail: `${target}:${journal.failure.line}` };
  }
  if (journal.foreign || !journal.header || identity(journal.header) !== identity(header)) {
    return { ...EMPTY_PAGE, error: 'DELEGATION_TRACE_ID_MISMATCH' };
  }
  return pageOf(header, await journalSource(journal, header, target), request);
}

async function recordsToolCall(
  record: ActiveTrace | undefined,
  target: string,
  callId: string,
  toolCallId: string,
): Promise<boolean> {
  const blocks = record
    ? record.projection.trace.blocks
    : await readJournal(target, callId).then((journal) =>
        journal.failure ? [] : [...journal.steps.values()].map((step) => step.shape),
      );
  return blocks.some((block) => block.toolCalls.some((call) => call.id === toolCallId));
}

function contentAvailable(
  header: DelegationTraceHeader,
  kind: Exclude<DelegationContentKind, 'tool_receipt'>,
): boolean {
  switch (kind) {
    case 'task':
      return header.taskAvailable;
    case 'sent_prompt':
      return header.sentPromptAvailable === true;
    case 'invocation':
      return header.invocationAvailable;
    case 'final':
      return header.finalAvailable === true;
    case 'parent_receipt':
      return header.parentReceiptAvailable === true;
  }
}

/** Byte offsets avoid rereading long bodies; a page never splits a UTF-8 scalar. */
function decodePage(bytes: Buffer, count: number, start: number, size: number): DelegationContentPage {
  let length = count;
  let text = '';
  let decoded = count === 0;
  for (let attempt = 0; attempt < 4 && length > 0; attempt += 1) {
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
      decoded = true;
      break;
    } catch {
      length -= 1;
    }
  }
  if (!decoded) throw new AppError('DELEGATION_CONTENT_INVALID_UTF8');
  const end = start + length;
  return { text, nextOffset: end < size ? end : null, total: size };
}

async function readBodyPage(file: string, offset: number): Promise<DelegationContentPage> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(file, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new AppError('DELEGATION_CONTENT_UNAVAILABLE', undefined, { cause: error });
    }
    throw error;
  }
  try {
    const { size } = await handle.stat();
    const start = Math.min(Math.max(offset, 0), size);
    const bytes = Buffer.allocUnsafe(Math.min(PAGE_BYTES, size - start));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
    return decodePage(bytes, bytesRead, start, size);
  } finally {
    await handle.close();
  }
}

export const delegationTraceStore = {
  /** The profiles of this session's delegations that have ended, however they ended (complete, failed, cancelled). */
  endedDelegationProfiles(sessionId: string): Set<string> {
    const location = sessionRecordStore.findSessionLocation(sessionId);
    const directory = location ? path.join(location.sessionPath, 'delegations') : null;
    const ended = new Set<string>();
    if (!directory || !fs.existsSync(directory)) return ended;
    for (const name of fs.readdirSync(directory)) {
      if (!name.endsWith('.jsonl')) continue;
      const stored = newestStoredHeader(path.join(directory, name));
      if (stored && currentHeader(sessionId, stored).status !== 'running') ended.add(stored.profile);
    }
    return ended;
  },
  start(sessionId: string, input: StartInput): void {
    const ownerKey = key(sessionId, input.parentToolCallId);
    const running = active.get(ownerKey);
    if (running) {
      if (running.identity !== identity(input)) throw new AppError('DELEGATION_TRACE_ID_CONFLICT');
      return;
    }
    const target = locate(sessionId, input.parentToolCallId);
    if (!target) return;
    const existing = storedHeader(target, input.parentToolCallId);
    if (existing) {
      if (identity(existing) !== identity(input)) throw new AppError('DELEGATION_TRACE_ID_CONFLICT');
      return;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const record = createRecord(sessionId, target, initialHeader(target, input));
    record.counts.appendBytes += createJournal(target, serializeLine({ kind: 'start', header: record.header }));
    record.counts.lines += 1;
    active.set(ownerKey, record);
    if (input.mode === 'background') activeExecutions.add(ownerKey);
    writeHead(record);
    publish(record, true);
  },
  updateTask(
    sessionId: string,
    callId: string,
    childIdentity: string,
    taskBody: DelegationTaskBody,
    sentPrompt: string,
  ): void {
    const record = owned(sessionId, callId, childIdentity);
    if (!record) return;
    const text = safeText(taskBody);
    const taskAvailable = writeBody(record.target, 'task', text);
    settle(record, {
      task: preview(safeText(taskBody.capsule.task || taskBody.capsule.goal)),
      taskLength: text.length,
      sentPromptAvailable: writeBody(record.target, 'sent_prompt', safeText(sentPrompt)),
      taskAvailable,
      ...(taskAvailable ? {} : { taskUnavailableReason: 'DELEGATION_CONTENT_LIMIT_EXCEEDED' }),
    });
  },
  setPreparedRoute(
    sessionId: string,
    callId: string,
    childIdentity: string,
    route: NonNullable<DelegationTraceHeader['preparedRoute']>,
  ): void {
    const record = owned(sessionId, callId, childIdentity);
    if (record) settle(record, { preparedRoute: route });
  },
  event(sessionId: string, callId: string, childIdentity: string, event: AgentEvent): void {
    const record = owned(sessionId, callId, childIdentity);
    // Progress is ephemeral: a delegation's trace keeps what happened, not where a running call stood.
    if (!record || event.type === 'tool.progress') return;
    if (isStreamEvent(event)) {
      if (streamChangesTrace(event)) queueStream(record, event);
      return;
    }
    projectPending(record);
    if (event.type === 'tool.completed') {
      const { result, toolCallId } = event.payload;
      if (writeBody(record.target, 'tool_receipt', safeText(result), toolCallId)) record.toolReceipts.add(toolCallId);
    }
    record.projection = projectDelegatedEvent(record.projection, event);
    record.persistSoon ??= setImmediate(() => settleLater(record));
  },
  finish(
    sessionId: string,
    callId: string,
    childIdentity: string,
    status: DelegationTraceHeader['status'],
    result: string,
    configurationError?: DelegationTraceHeader['configurationError'],
  ): void {
    const record = owned(sessionId, callId, childIdentity);
    if (!record) return;
    cancelTimers(record);
    projectPending(record);
    const completedAt = Date.now();
    record.projection.trace = finalizeTrace(record.projection.trace, settledAs(status), undefined, completedAt);
    const text = safeText(result);
    const hasFinal = text.trim().length > 0;
    const finalAvailable = status === 'complete' && hasFinal && writeBody(record.target, 'final', text);
    persist(record, {
      status,
      completedAt,
      ...(status === 'complete'
        ? {
            finalPreview: preview(text),
            finalLength: text.length,
            finalAvailable,
            ...(!hasFinal || finalAvailable ? {} : { finalUnavailableReason: 'DELEGATION_CONTENT_LIMIT_EXCEEDED' }),
          }
        : { error: preview(text), ...(status === 'failed' && configurationError ? { configurationError } : {}) }),
    });
    rememberJournal(record.target, journalOf(record));
    active.delete(key(sessionId, callId));
    recordFinished(record);
  },
  setExecutionStatus(sessionId: string, callId: string, childIdentity: string, status: ExecutionStatus): void {
    const ownerKey = key(sessionId, callId);
    const record = active.get(ownerKey);
    let patched = false;
    if (record) {
      const patch = record.identity === childIdentity ? executionPatch(record.header, status) : null;
      if (patch) settle(record, patch);
      patched = patch !== null;
    } else {
      const target = locate(sessionId, callId);
      const header = target ? storedHeader(target, callId) : null;
      const patch = header && identity(header) === childIdentity ? executionPatch(header, status) : null;
      if (target && header && patch) writeStored(sessionId, target, header, patch);
      patched = patch !== null;
    }
    if (patched && TERMINAL_EXECUTION.has(status)) activeExecutions.delete(ownerKey);
  },
  setParentReceipt(sessionId: string, callId: string, result: unknown): void {
    const record = active.get(key(sessionId, callId));
    const target = record?.target ?? locate(sessionId, callId);
    if (!target) return;
    const stored = record ? null : storedHeader(target, callId);
    if (!record && !stored) return;
    const text = safeText(result);
    const patch = {
      parentReceiptPreview: preview(text),
      parentReceiptAvailable: writeBody(target, 'parent_receipt', text),
    };
    if (record) settle(record, patch);
    else if (stored) writeStored(sessionId, target, stored, patch);
  },
  /**
   * A page of steps. A running record answers from memory with what it has persisted; any other record is read from
   * its journal, a megabyte at a time, and kept parsed for the next read.
   */
  async read(
    sessionId: string,
    callId: string,
    cursor: number,
    pageSize = 40,
    sinceRevision?: number,
  ): Promise<DelegationTracePage> {
    const request = { cursor, pageSize, sinceRevision };
    const record = active.get(key(sessionId, callId));
    if (record) return pageOf(currentHeader(sessionId, record.header), activeSource(record), request);
    const target = locate(sessionId, callId);
    if (!target) return { ...EMPTY_PAGE, error: 'DELEGATION_TRACE_UNAVAILABLE' };
    try {
      return await storedPage(sessionId, callId, target, request);
    } catch (error) {
      return {
        ...EMPTY_PAGE,
        error: error instanceof AppError ? error.code : 'DELEGATION_TRACE_READ_FAILED',
        errorDetail: error instanceof Error ? error.message : String(error),
      };
    }
  },
  async readContent(
    sessionId: string,
    callId: string,
    childIdentity: Pick<DelegationTraceHeader, 'childSessionId' | 'executionId' | 'generation'>,
    kind: DelegationContentKind,
    offset: number,
    stepId?: string,
  ): Promise<DelegationContentPage> {
    const record = active.get(key(sessionId, callId));
    const target = record?.target ?? locate(sessionId, callId);
    if (!target) throw new AppError('DELEGATION_CONTENT_DENIED');
    const header = record?.header ?? storedHeader(target, callId);
    if (!header || identity(header) !== identity(childIdentity)) throw new AppError('DELEGATION_CONTENT_DENIED');
    if (kind === 'tool_receipt') {
      if (!stepId || !(await recordsToolCall(record, target, callId, stepId))) {
        throw new AppError('DELEGATION_CONTENT_DENIED');
      }
    } else if (!contentAvailable(header, kind)) {
      throw new AppError('DELEGATION_CONTENT_UNAVAILABLE');
    }
    return readBodyPage(bodyLocation(target, kind, stepId), offset);
  },
  /** A session is being deleted: its running records stop writing and its parsed journals are forgotten. */
  removeSession(sessionId: string): void {
    const prefix = `${sessionId}\u0000`;
    for (const [ownerKey, record] of active) {
      if (!ownerKey.startsWith(prefix)) continue;
      cancelTimers(record);
      if (record.publishTimer) clearTimeout(record.publishTimer);
      active.delete(ownerKey);
    }
    for (const ownerKey of activeExecutions) if (ownerKey.startsWith(prefix)) activeExecutions.delete(ownerKey);
    const location = sessionRecordStore.findSessionLocation(sessionId);
    if (!location) return;
    forgetJournals(path.join(location.sessionPath, 'delegations'));
  },
  /** Persists what every running record has queued; shutdown calls it before the latest-only writes drain. */
  flushActive(): void {
    for (const record of active.values()) settleLater(record);
  },
};

export interface DelegationTaskBody {
  capsule: DelegationCapsule;
  completionRequirements: string[];
}
