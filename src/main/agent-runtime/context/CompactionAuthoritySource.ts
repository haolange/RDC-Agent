import fs from 'node:fs';
import { z } from 'zod';
import { generateShortId } from '@shared/utils/id';
import { AppError } from '@shared/errors/appError';
import { sessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';
import { TaskRegistry } from '../tasks/TaskRegistry';
import { collectOpenInvestigationWork, type OpenInvestigationWork } from '../../investigation/openInvestigationWork';
import { createSessionTaskStore } from '../tasks/sessionTaskStore';
import { investigationArtifactService } from '../../investigation/InvestigationArtifactService';
import {
  delegatedArtifactOwner,
  delegatedArtifactReferences,
  grantDelegatedOutput,
} from '../../sessions/artifacts/DelegatedArtifactAccess';
import { getDelegatedTaskScope } from '../tasks/DelegatedTaskScopes';
import { hashScopedResource } from '../../runtime/ScopedResourceResolver';
import { referenceContextImage } from './ContextImageReferences';
import type { AgentMessage, Message } from '../core/types';
import type { TaskExecutionRecord, TaskRecord } from '../tasks/TaskContracts';
import type { InvestigationArtifactManifest } from '@shared/types/renderdocInvestigation';

interface AuthorityState {
  tasks: TaskRecord[];
  executions: TaskExecutionRecord[];
  artifactRefs: Array<{ uri: string; hash: string }>;
  investigation: Array<{ manifest: InvestigationArtifactManifest; record: unknown; uri: string; hash: string }>;
}

const AUTHORITY_CONTEXT_CHAR_LIMIT = 96_000;

type ArchivedMedia = { messageIndex: number; blockIndex: number; uri: string; hash: string; mimeType: string };

const SourceRefSchema = z.object({ uri: z.string(), hash: z.string() });
const SourceEnvelopeSchema = z.discriminatedUnion('encoding', [
  z.object({ encoding: z.literal('json-chunks'), chunks: z.array(z.string()) }),
  z.object({ encoding: z.literal('json-chunk-parts'), parts: z.array(SourceRefSchema).min(1) }),
]);
const SourcePartSchema = z.object({ chunks: z.array(z.string()) });
/** The archived source this module wrote: the portable journal projection, its media sidecars and an optional prefix link. */
const ArchivedSourceSchema = z.object({
  journalMessages: z.array(
    z.custom<AgentMessage>((value) => typeof value === 'object' && value !== null && !Array.isArray(value)),
  ),
  media: z.array(
    z.object({
      messageIndex: z.number(),
      blockIndex: z.number(),
      uri: z.string(),
      hash: z.string(),
      mimeType: z.string(),
    }),
  ),
  journalPrefix: z
    .object({ uri: z.string(), hash: z.string(), count: z.number().int().nonnegative().safe() })
    .optional(),
});

/** A stored part of the archived source; anything else is an invalid source, never a partial one. */
function parseSourcePart<T>(schema: z.ZodType<T>, value: unknown, part: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new AppError('CONTEXT_WINDOW_INVALID', `malformed source ${part}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/**
 * The archived journal is a portable projection; image bytes live in verified artifacts named by the same reference an
 * ended turn's journal entry carries. With `onMedia`, each image is stored and reported; without it, only named.
 */
export function projectCompactionJournalMessages(
  sessionId: string,
  messages: AgentMessage[],
  onMedia?: (entry: ArchivedMedia) => void,
): AgentMessage[] {
  return messages.map((message, messageIndex) => {
    if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'toolResult') return message;
    const typed = message as Message;
    if (typeof typed.content === 'string') return typed;
    const content = typed.content
      .filter((block) => block.type !== 'thinking')
      .map((block, blockIndex) => {
        if (block.type === 'toolCall') {
          const { providerOutputRef: _ref, ...call } = block;
          return call;
        }
        if (block.type !== 'image') return block;
        const reference = referenceContextImage(sessionId, block, { store: Boolean(onMedia) });
        onMedia?.({ messageIndex, blockIndex, uri: reference.uri, hash: reference.hash, mimeType: block.mimeType });
        return { type: 'text' as const, text: reference.text };
      });
    if (typed.role === 'assistant') {
      const { providerState: _state, ...visible } = typed;
      return { ...visible, content } as AgentMessage;
    }
    return { ...typed, content } as AgentMessage;
  });
}

async function readParts(owner: string, parts: Array<{ uri: string; hash: string }>): Promise<string[]> {
  const chunks: string[] = [];
  for (const { uri, hash } of parts) {
    const part = await sessionArtifactResolver.load(owner, uri, { expectedHash: hash });
    chunks.push(...parseSourcePart(SourcePartSchema, JSON.parse(part.bytes.toString('utf8')), 'part').chunks);
  }
  return chunks;
}

/** One checkpoint's whole journal, its earlier segments included, and the hash the checkpoint is cited by. */
async function readJournalChain(
  owner: string,
  uri: string,
  expectedHash?: string,
  visited = new Set<string>(),
): Promise<{ hash: string; messages: AgentMessage[] }> {
  if (visited.size >= 512 || visited.has(uri))
    throw new AppError('CONTEXT_WINDOW_INVALID', 'source chain is cyclic or too deep.');
  visited.add(uri);
  const saved = await sessionArtifactResolver.load(owner, uri, { expectedHash });
  const envelope = parseSourcePart(SourceEnvelopeSchema, JSON.parse(saved.bytes.toString('utf8')), 'envelope');
  const chunks = envelope.encoding === 'json-chunks' ? envelope.chunks : await readParts(owner, envelope.parts);
  let archived: unknown;
  try {
    archived = JSON.parse(chunks.join(''));
  } catch (error) {
    throw new AppError('CONTEXT_WINDOW_INVALID', 'archived journal is not JSON.', { cause: error });
  }
  const source = parseSourcePart(ArchivedSourceSchema, archived, 'journal');
  for (const entry of source.media) await sessionArtifactResolver.load(owner, entry.uri, { expectedHash: entry.hash });
  if (!source.journalPrefix) return { hash: saved.hash, messages: source.journalMessages };
  const prior = await readPrefix(owner, source.journalPrefix, visited);
  return { hash: saved.hash, messages: [...prior, ...source.journalMessages] };
}

/** The earlier segment a checkpoint continues, holding exactly the messages it was linked with. */
async function readPrefix(
  owner: string,
  prefix: { uri: string; hash: string; count: number },
  visited?: Set<string>,
): Promise<AgentMessage[]> {
  const { messages } = await readJournalChain(owner, prefix.uri, prefix.hash, visited);
  if (messages.length !== prefix.count) throw new AppError('CONTEXT_WINDOW_INVALID', 'source prefix count changed.');
  return messages;
}

/** Recover the original source only after every manifest, part and media hash is checked. */
export async function readCompactionAuthorityJournal(
  sessionId: string,
  uri: string,
  expectedHash: string,
): Promise<AgentMessage[]> {
  const owner = delegatedArtifactOwner(sessionId) ?? sessionId;
  return (await readJournalChain(owner, uri, expectedHash)).messages;
}

/** The work the investigation recorded as still open: the latest checkpoint's frontier and the open Challenges. */
function openInvestigationWorkOf(state: AuthorityState): OpenInvestigationWork | null {
  return collectOpenInvestigationWork(
    state.investigation.map((item) => ({
      kind: item.manifest.kind,
      status: item.manifest.status,
      createdAt: item.manifest.createdAt,
      record: item.record,
    })),
  );
}

/** Keep the complete state in the source artifact while bounding what enters the model prompt. */
function compactAuthorityState(state: AuthorityState, archiveUri: string, stateHash: string): Record<string, unknown> {
  const active = (status: TaskRecord['status']): boolean =>
    status === 'pending' || status === 'in_progress' || status === 'blocked';
  const openWork = openInvestigationWorkOf(state);
  return {
    authorityArchive: archiveUri,
    authorityStateHash: stateHash,
    // Content, not only an index entry: a summary must not drop recorded but unperformed checks.
    ...(openWork ? { openInvestigationWork: openWork } : {}),
    authorityStateOmittedFromPrompt: true,
    tasks: state.tasks.map((task) => ({
      id: task.id,
      subject: task.subject,
      status: task.status,
      parentTaskId: task.parentTaskId,
      blockedBy: task.blockedBy,
      executionIds: task.executionIds,
      ...(task.statusReason
        ? { statusReason: task.statusReason.slice(0, 240), statusReasonTruncated: task.statusReason.length > 240 }
        : {}),
      ...(active(task.status)
        ? { description: task.description.slice(0, 500), completionRequirements: task.completionRequirements }
        : {}),
    })),
    executions: state.executions.map((execution) => ({
      id: execution.id,
      taskId: execution.taskId,
      generation: execution.generation,
      mode: execution.mode,
      status: execution.status,
      ...(execution.result
        ? {
            result: {
              disposition: execution.result.disposition,
              summary: execution.result.summary.slice(0, 240),
              summaryTruncated: execution.result.summary.length > 240,
              resultRef: execution.result.resultRef,
              resultHash: execution.result.resultHash,
              error: execution.result.error?.slice(0, 240),
            },
          }
        : {}),
    })),
    artifactRefs: state.artifactRefs,
    investigation: state.investigation.map((item) => ({
      uri: item.uri,
      hash: item.hash,
      manifest: {
        artifactId: item.manifest.artifactId,
        kind: item.manifest.kind,
        status: item.manifest.status,
        title: item.manifest.title,
        contentRef: item.manifest.contentRef,
        contentHash: item.manifest.contentHash,
        sourceRefs: item.manifest.sourceRefs,
        supersedes: item.manifest.supersedes,
      },
    })),
  };
}

/** A long session may outgrow even its record index. Keep a declared partial
 * index in the model window; the complete state remains in authorityArchive. */
function boundAuthorityContext(
  state: AuthorityState,
  archiveUri: string,
  stateHash: string,
  media: ArchivedMedia[],
): string {
  const projected = compactAuthorityState(state, archiveUri, stateHash);
  const complete = JSON.stringify({ ...projected, media });
  if (complete.length <= AUTHORITY_CONTEXT_CHAR_LIMIT) return complete;

  const active = (status: unknown): boolean => status === 'pending' || status === 'in_progress' || status === 'blocked';
  const taskIndex = (projected.tasks as Array<Record<string, unknown>>)
    .map((_, index) => index)
    .sort(
      (left, right) =>
        Number(active((projected.tasks as Array<Record<string, unknown>>)[right]?.status)) -
          Number(active((projected.tasks as Array<Record<string, unknown>>)[left]?.status)) || right - left,
    );
  const entries = {
    tasks: (projected.tasks as Array<Record<string, unknown>>).map((task) => ({
      ...task,
      subject: typeof task.subject === 'string' ? task.subject.slice(0, 180) : task.subject,
      description: typeof task.description === 'string' ? task.description.slice(0, 300) : task.description,
      completionRequirements: Array.isArray(task.completionRequirements)
        ? task.completionRequirements.slice(0, 6)
        : task.completionRequirements,
      executionIds: Array.isArray(task.executionIds) ? task.executionIds.slice(-8) : task.executionIds,
      blockedBy: Array.isArray(task.blockedBy) ? task.blockedBy.slice(-8) : task.blockedBy,
    })),
    executions: projected.executions as unknown[],
    artifactRefs: projected.artifactRefs as unknown[],
    investigation: (projected.investigation as Array<Record<string, unknown>>).map((item) => {
      const manifest = item.manifest as Record<string, unknown>;
      return {
        ...item,
        manifest: {
          ...manifest,
          title: typeof manifest.title === 'string' ? manifest.title.slice(0, 180) : manifest.title,
          sourceRefCount: Array.isArray(manifest.sourceRefs) ? manifest.sourceRefs.length : 0,
          sourceRefs: undefined,
        },
      };
    }),
    media,
  };
  type IndexKind = keyof typeof entries;
  const kinds: IndexKind[] = ['tasks', 'executions', 'artifactRefs', 'investigation', 'media'];
  const limits = Object.fromEntries(kinds.map((kind) => [kind, entries[kind].length])) as Record<IndexKind, number>;
  const select = (kind: IndexKind): unknown[] => {
    if (kind !== 'tasks') return entries[kind].slice(-limits[kind]);
    const selected = new Set(taskIndex.slice(0, limits.tasks));
    return entries.tasks.filter((_, index) => selected.has(index));
  };
  for (;;) {
    const selected = Object.fromEntries(kinds.map((kind) => [kind, select(kind)])) as Record<IndexKind, unknown[]>;
    const indexCoverage = Object.fromEntries(
      kinds.map((kind) => [
        kind,
        {
          total: entries[kind].length,
          included: selected[kind].length,
          omitted: entries[kind].length - selected[kind].length,
        },
      ]),
    );
    const context = JSON.stringify({
      ...projected,
      ...selected,
      indexCoverage: {
        complete: false,
        instruction:
          'This is a partial index. Read authorityArchive by URI and hash before relying on omitted tasks, executions, artifacts, investigation records or media.',
        ...indexCoverage,
      },
    });
    if (context.length <= AUTHORITY_CONTEXT_CHAR_LIMIT) return context;
    const largest = kinds
      .filter((kind) => limits[kind] > 0)
      .sort((left, right) => JSON.stringify(selected[right]).length - JSON.stringify(selected[left]).length)[0];
    if (!largest)
      throw new AppError(
        'COMPACTION_AUTHORITY_TOO_LARGE',
        'even the partial authority index exceeds the bounded input.',
      );
    limits[largest] = Math.floor(limits[largest] / 2);
  }
}
/** App composition assembles domain records; the generic compactor does not invent investigation steps. */
/** Every artifact the session holds, by the hash it has now. */
async function ownedArtifactReferences(owner: string): Promise<Array<{ uri: string; hash: string }>> {
  const references: Array<{ uri: string; hash: string }> = [];
  for (const uri of sessionArtifactResolver.list(owner)) {
    if (uri.includes('/compaction-authority/')) continue;
    references.push({ uri, hash: (await sessionArtifactResolver.load(owner, uri)).hash });
  }
  return references;
}

async function collectCompactionAuthorityState(sessionId: string): Promise<AuthorityState> {
  const owner = delegatedArtifactOwner(sessionId) ?? sessionId;
  const scope = getDelegatedTaskScope(sessionId);
  if (owner !== sessionId && !scope)
    throw new AppError('COMPACTION_SCOPE_UNAVAILABLE', 'delegated task scope is required.');
  const tasks = new TaskRegistry(createSessionTaskStore(scope?.ownerSessionId ?? owner));
  const snapshot = await tasks.readConsistentSnapshot();
  const included = new Set(scope ? [scope.rootTaskId] : snapshot.tasks.map((task) => task.id));
  for (let changed = true; changed;) {
    changed = false;
    for (const task of snapshot.tasks)
      if (task.parentTaskId && included.has(task.parentTaskId) && !included.has(task.id)) {
        included.add(task.id);
        changed = true;
      }
  }
  const taskRecords = snapshot.tasks.filter((task) => included.has(task.id));
  const executions = snapshot.executions.filter((execution) => included.has(execution.taskId));
  const artifactRefs = (delegatedArtifactReferences(sessionId) ?? (await ownedArtifactReferences(owner))).filter(
    (ref) => !ref.uri.includes('/compaction-authority/'),
  );
  const investigation = scope
    ? []
    : (await investigationArtifactService.snapshot(owner)).graphRecords().map((read) => {
        return { manifest: read.manifest, record: read.record, uri: read.contentUri, hash: read.contentHash };
      });
  return { tasks: taskRecords, executions, artifactRefs, investigation };
}
/** The authority state as the text that is hashed and handed to the compactor. */
export async function readCompactionAuthorityState(sessionId: string): Promise<string> {
  return JSON.stringify(await collectCompactionAuthorityState(sessionId));
}
export async function saveCompactionAuthoritySource(
  sessionId: string,
  journalMessages: Message[],
): Promise<{
  uri: string;
  hash: string;
  context: string;
  stateHash: string;
  tasks: AuthorityState['tasks'];
  artifactRefs: AuthorityState['artifactRefs'];
  openWork: OpenInvestigationWork | null;
  parts: Array<{ uri: string; hash: string }>;
  journalPrefix?: { uri: string; hash: string; count: number };
}> {
  const owner = delegatedArtifactOwner(sessionId) ?? sessionId;
  const fullState = await collectCompactionAuthorityState(sessionId);
  const authorityContext = JSON.stringify(fullState);
  const uri = `session://tool-outputs/compaction-authority/${generateShortId()}.json`;
  // A checkpoint is an append-only journal segment when an earlier verified
  // source covers the same canonical prefix. Keep the prior URI/hash as a
  // readable link instead of copying the entire session into every checkpoint.
  const priorCandidates = sessionArtifactResolver
    .list(owner, 'tool-outputs')
    .filter((candidate) => /^session:\/\/tool-outputs\/compaction-authority\/[a-z0-9]+\.json$/u.test(candidate))
    .map((candidate) => ({
      uri: candidate,
      modified: fs.statSync(sessionArtifactResolver.resolve(owner, candidate).absolutePath).mtimeMs,
    }))
    .sort((left, right) => right.modified - left.modified);
  let journalPrefix: { uri: string; hash: string; count: number } | undefined;
  for (const candidate of priorCandidates) {
    const { hash, messages: prior } = await readJournalChain(owner, candidate.uri);
    if (prior.length > journalMessages.length) continue;
    const currentPrefix = projectCompactionJournalMessages(sessionId, journalMessages.slice(0, prior.length));
    if (hashScopedResource(currentPrefix) !== hashScopedResource(prior)) continue;
    journalPrefix = { uri: candidate.uri, hash, count: prior.length };
    break;
  }
  const media: ArchivedMedia[] = [];
  const segmentStart = journalPrefix?.count ?? 0;
  // Media is indexed by canonical journal position, the same #N the compaction transcript and host facts cite.
  const recoverableMessages = projectCompactionJournalMessages(
    sessionId,
    journalMessages.slice(segmentStart),
    (entry) => media.push({ ...entry, messageIndex: segmentStart + entry.messageIndex }),
  );
  const stateHash = hashScopedResource(authorityContext);
  const fullContext = JSON.stringify({ ...fullState, media });
  const compacted = fullContext.length > AUTHORITY_CONTEXT_CHAR_LIMIT;
  const context = compacted ? boundAuthorityContext(fullState, uri, stateHash, media) : fullContext;
  if (context.length > AUTHORITY_CONTEXT_CHAR_LIMIT)
    throw new AppError(
      'COMPACTION_AUTHORITY_TOO_LARGE',
      'authoritative task/artifact index exceeds the bounded compaction input; retain current context.',
    );
  const original = JSON.stringify({
    ...JSON.parse(context),
    ...(compacted ? { fullAuthorityState: fullState } : {}),
    ...(journalPrefix ? { journalPrefix } : {}),
    journalMessages: recoverableMessages,
  });
  const chunks = Array.from({ length: Math.ceil(original.length / 4000) }, (_, index) =>
    original.slice(index * 4000, (index + 1) * 4000),
  );
  const parts: Array<{ uri: string; hash: string }> = [];
  // Bound each artifact by UTF-8 bytes, including media encoded in the original journal.
  let group: string[] = [];
  let size = 0;
  const write = (target: string, content: string) => {
    const saved = sessionArtifactResolver.write(owner, target, content, { mimeType: 'application/json' });
    grantDelegatedOutput(sessionId, target, saved.hash);
    return { uri: target, hash: saved.hash };
  };
  for (const chunk of chunks) {
    if (size + Buffer.byteLength(JSON.stringify(chunk)) > 1_000_000 && group.length) {
      parts.push(write(uri.replace('.json', `-part-${parts.length}.json`), JSON.stringify({ chunks: group }, null, 2)));
      group = [];
      size = 0;
    }
    group.push(chunk);
    size += Buffer.byteLength(JSON.stringify(chunk));
  }
  const body = parts.length
    ? (parts.push(
        write(uri.replace('.json', `-part-${parts.length}.json`), JSON.stringify({ chunks: group }, null, 2)),
      ),
      {
        encoding: 'json-chunk-parts',
        reconstruction: 'Read each part by URI/hash in order, join all chunks without separators, then parse JSON.',
        parts,
      })
    : { encoding: 'json-chunks', reconstruction: 'Join chunks without separators, then parse JSON.', chunks };
  const saved = write(uri, JSON.stringify(body, null, 2));
  return {
    ...saved,
    context,
    stateHash,
    tasks: fullState.tasks,
    artifactRefs: fullState.artifactRefs,
    openWork: openInvestigationWorkOf(fullState),
    parts: [...parts, ...media.map(({ uri, hash }) => ({ uri, hash }))],
    journalPrefix,
  };
}
/** Checks a source just written: its own files by hash, then the earlier segments it links to. */
export async function verifyCompactionAuthoritySource(
  sessionId: string,
  ref: {
    uri: string;
    hash: string;
    parts?: Array<{ uri: string; hash: string }>;
    journalPrefix?: { uri: string; hash: string; count: number };
  },
): Promise<void> {
  const owner = delegatedArtifactOwner(sessionId) ?? sessionId;
  for (const entry of [ref, ...(ref.parts ?? [])])
    await sessionArtifactResolver.load(owner, entry.uri, { expectedHash: entry.hash });
  if (ref.journalPrefix) await readPrefix(owner, ref.journalPrefix);
}
