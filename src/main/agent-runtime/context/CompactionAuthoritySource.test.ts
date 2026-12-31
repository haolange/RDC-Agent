import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { investigationMethodCapsule, investigationMethodCases } from '../../testing/fixtures/investigationMethodCases';
const io = vi.hoisted(() => {
  const loadSync = vi.fn();
  return {
    write: vi.fn(),
    loadSync,
    load: async (...args: unknown[]) => loadSync(...args),
    resolve: vi.fn(),
    list: vi.fn((): string[] => []),
  };
});
const authority = vi.hoisted(() => ({
  tasks: [] as unknown[],
  executions: [] as unknown[],
  investigation: [] as Array<{
    manifest: { artifactId: string };
    record: unknown;
    contentUri: string;
    contentHash: string;
  }>,
}));
vi.mock('../../sessions/artifacts/SessionArtifactResolver', () => ({ sessionArtifactResolver: io }));
vi.mock('../tasks/sessionTaskStore', () => ({
  createSessionTaskStore: () => ({
    withLock: async (_key: string, action: () => Promise<unknown>) => action(),
    listTasks: async () => authority.tasks,
    listExecutions: async () => authority.executions,
  }),
}));
vi.mock('../../investigation/InvestigationArtifactService', () => ({
  investigationArtifactService: {
    snapshot: async () => ({
      graphRecords: () => authority.investigation.map((item) => ({ ...item, manifest: item.manifest })),
    }),
  },
}));
import { registerDelegatedTaskScope } from '../tasks/DelegatedTaskScopes';
import { grantDelegatedArtifactAccess } from '../../sessions/artifacts/DelegatedArtifactAccess';
import { readArchivedJournalMessage } from '../tools/primitives/archivedJournalMessage';
import { serializeHandoffSourceTranscript } from './StructuredHandoffBuilder';
import {
  projectCompactionJournalMessages,
  readCompactionAuthorityJournal,
  saveCompactionAuthoritySource,
  verifyCompactionAuthoritySource,
} from './CompactionAuthoritySource';
import type { Message } from '../core/types';
beforeEach(() => {
  vi.clearAllMocks();
  authority.tasks = [];
  authority.executions = [];
  authority.investigation = [];
  io.list.mockReturnValue([]);
  // No receipted tool image exists unless a test writes one.
  io.resolve.mockReturnValue({ absolutePath: path.join(os.tmpdir(), 'gpu-absent-artifact') });
  io.write.mockReturnValue({ hash: 'a'.repeat(64) });
  io.loadSync.mockReturnValue({ hash: 'a'.repeat(64) });
});
describe('authoritative compaction checkpoint', () => {
  it.each(['只读调查。', '最多替换两次。', '调查画面异常。'])(
    'keeps the source of %s and the independent tool receipts recoverable at the signed checkpoint',
    async (request) => {
      const messages = [
        { role: 'user' as const, content: request, timestamp: 1 },
        {
          role: 'toolResult' as const,
          toolName: 'shell',
          toolCallId: 'inspect',
          timestamp: 2,
          isError: false as const,
          content: [{ type: 'text' as const, text: 'sample value 0.4' }],
        },
      ];
      const ref = await saveCompactionAuthoritySource('session', messages);
      const envelope = JSON.parse(io.write.mock.calls.at(-1)![2] as string);
      expect(JSON.parse(envelope.chunks.join('')).journalMessages).toEqual(messages);
      await expect(verifyCompactionAuthoritySource('session', ref)).resolves.toBeUndefined();
    },
  );
  it('keeps a script result nested calls in the archive and leaves them out of the message the model reads back', async () => {
    const script: Message = {
      role: 'toolResult',
      toolCallId: 'script',
      toolName: 'tool_script',
      content: [{ type: 'text', text: 'printed' }],
      isError: false,
      timestamp: 2,
      nestedExchanges: [
        {
          call: { type: 'toolCall', id: 'script.1', name: 'gpu', arguments: {} },
          result: {
            role: 'toolResult',
            toolCallId: 'script.1',
            toolName: 'gpu',
            content: [{ type: 'text', text: 'unprinted native result' }],
            isError: false,
            timestamp: 1,
          },
        },
      ],
    };
    const saved = await saveCompactionAuthoritySource('session', [script]);
    const written = io.write.mock.calls.at(-1)![2] as string;
    io.loadSync.mockReturnValue({ hash: saved.hash, bytes: Buffer.from(written) });
    expect((await readCompactionAuthorityJournal('session', saved.uri, saved.hash))[0]).toEqual(script);
    const read = await readArchivedJournalMessage('session', saved.uri, saved.hash, 0);
    expect(JSON.stringify(read)).toContain('printed');
    expect(JSON.stringify(read)).not.toContain('unprinted native result');
  });

  it('archives competing synthetic cases and conditional negatives as recoverable source material', async () => {
    const source = { cases: investigationMethodCases, capsule: investigationMethodCapsule };
    const messages = [{ role: 'user' as const, content: JSON.stringify(source), timestamp: 1 }];
    const saved = await saveCompactionAuthoritySource('session', messages);
    const envelope = JSON.parse(io.write.mock.calls.at(-1)![2] as string);
    const archive = JSON.parse(envelope.chunks.join(''));
    const recovered = JSON.parse(archive.journalMessages[0].content);
    expect(recovered).toEqual(source);
    expect(recovered.capsule.hypotheses).toHaveLength(2);
    expect(recovered.capsule.negativePaths[0].recheckWhen).toBe('capture or transfer settings change');
    expect(recovered.capsule.stopConditions[0]).toContain('replay identity is unverified');
    await expect(verifyCompactionAuthoritySource('session', saved)).resolves.toBeUndefined();
    expect(io.loadSync).toHaveBeenCalledWith('session', saved.uri, { expectedHash: saved.hash });
  });

  it('preserves critical long-message tails and writes bounded lines that can be paged', async () => {
    const text = 'x'.repeat(50000) + ' critical-tail: hypothesis only, recheck when capture changes';
    const messages = [{ role: 'user' as const, content: text, timestamp: 1 }];
    const saved = await saveCompactionAuthoritySource('session', messages);
    const content = io.write.mock.calls[0]![2] as string;
    expect(Math.max(...content.split('\n').map((line) => line.length))).toBeLessThan(5000);
    const chunks = JSON.parse(content).chunks as string[];
    expect(JSON.parse(chunks.join('')).journalMessages[0].content).toBe(text);
    expect(serializeHandoffSourceTranscript(messages)).toContain('critical-tail');
    await expect(verifyCompactionAuthoritySource('session', saved)).resolves.toBeUndefined();
  });
  it('fails closed on failed save or failed hash verification', async () => {
    io.write.mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    await expect(saveCompactionAuthoritySource('session', [])).rejects.toThrow(/disk full/);
    const saved = await saveCompactionAuthoritySource('session', []);
    io.loadSync.mockImplementationOnce(() => {
      throw new Error('hash mismatch');
    });
    await expect(verifyCompactionAuthoritySource('session', saved)).rejects.toThrow(/hash mismatch/);
  });
  it("returns only the delegated execution's granted references for compaction", async () => {
    const child = 'owner::subagent::scope';
    const allowed = 'session://tool-outputs/granted.json';
    const releaseGrant = grantDelegatedArtifactAccess(child, 'session', [allowed], [], io);
    const releaseScope = registerDelegatedTaskScope(child, { ownerSessionId: 'session', rootTaskId: 'task-root' });
    io.list.mockReturnValue(['session://tool-outputs/private.json']);
    try {
      const saved = await saveCompactionAuthoritySource(child, []);
      expect(saved.artifactRefs).toEqual([{ uri: allowed, hash: 'a'.repeat(64) }]);
      expect(JSON.stringify(saved)).not.toContain('private.json');
    } finally {
      releaseScope();
      releaseGrant();
    }
  });
  it('keeps an oversized task failure in the archived source while bounding the model context', async () => {
    const failure = 'signed replay recovery failed; '.repeat(4_000);
    authority.tasks = [
      {
        id: 'task-1',
        subject: 'Verify recovery',
        description: 'Keep the original failure',
        status: 'blocked',
        statusReason: failure,
        parentTaskId: undefined,
        blockedBy: [],
        executionIds: ['execution-1'],
        completionRequirements: [{ key: 'signed restore', kind: 'text' }],
      },
    ];
    authority.executions = [
      {
        id: 'execution-1',
        taskId: 'task-1',
        generation: 1,
        mode: 'direct',
        status: 'blocked',
        result: {
          disposition: 'blocked',
          summary: 'Recovery not proven',
          resultRef: 'session://tool-outputs/failure.json',
          resultHash: 'b'.repeat(64),
        },
      },
    ];
    io.list.mockReturnValue(['session://tool-outputs/failure.json']);
    const saved = await saveCompactionAuthoritySource('session', []);
    expect(saved.context.length).toBeLessThan(96_000);
    const context = JSON.parse(saved.context);
    expect(context.tasks[0]).toMatchObject({ id: 'task-1', status: 'blocked', statusReasonTruncated: true });
    expect(context.artifactRefs).toEqual([{ uri: 'session://tool-outputs/failure.json', hash: 'a'.repeat(64) }]);
    const manifest = JSON.parse(io.write.mock.calls.at(-1)![2] as string);
    const original = JSON.parse(manifest.chunks.join(''));
    expect(original.fullAuthorityState.tasks[0].statusReason).toBe(failure);
    expect(original.fullAuthorityState.executions[0].result.resultRef).toBe('session://tool-outputs/failure.json');
    expect(context.authorityArchive).toBe(saved.uri);
    expect(context.authorityStateHash).toBe(saved.stateHash);
  });
  it('indexes a long-running investigation without placing record bodies in the model input', async () => {
    authority.tasks = Array.from({ length: 24 }, (_, index) => ({
      id: `task-${index}`,
      subject: `Investigation step ${index}`,
      description: 'Current requirement '.repeat(20),
      status: index === 23 ? 'pending' : 'completed',
      blockedBy: [],
      blocks: [],
      executionIds: [`execution-${index}`],
      completionRequirements: [{ key: 'verify source identity', kind: 'text' }],
    }));
    authority.executions = Array.from({ length: 25 }, (_, index) => ({
      id: `execution-${index}`,
      taskId: `task-${index % 24}`,
      generation: 1,
      mode: 'direct',
      status: 'completed',
      result: {
        disposition: 'completed',
        summary: 'Verified source',
        resultRef: `session://tool-outputs/result-${index}.json`,
        resultHash: 'b'.repeat(64),
      },
    }));
    io.list.mockReturnValue(Array.from({ length: 121 }, (_, index) => `session://tool-outputs/result-${index}.json`));
    authority.investigation = Array.from({ length: 19 }, (_, index) => ({
      manifest: { artifactId: `record-${index}`, kind: 'evidence', status: 'ready', title: `Source ${index}` },
      record: { body: `raw evidence ${index} `.repeat(1_000) },
      contentUri: `session://investigation/records/record-${index}.json`,
      contentHash: 'c'.repeat(64),
    }));
    const saved = await saveCompactionAuthoritySource('session', []);
    const context = JSON.parse(saved.context);
    expect(saved.context.length).toBeLessThan(96_000);
    expect(context.tasks).toHaveLength(24);
    expect(context.executions).toHaveLength(25);
    expect(context.artifactRefs).toHaveLength(121);
    expect(context.investigation).toHaveLength(19);
    expect(saved.context).not.toContain('raw evidence');
    const archive = JSON.parse(io.write.mock.calls.at(-1)![2] as string);
    const original = JSON.parse(archive.chunks.join(''));
    expect(original.fullAuthorityState.investigation[18].record.body).toContain('raw evidence 18');
  });
  it('keeps a growing authority index recoverable when its compact listing exceeds the prompt cap', async () => {
    authority.tasks = Array.from({ length: 42 }, (_, index) => ({
      id: `task-${index}`,
      subject: `Investigation step ${index}`,
      status: index === 41 ? 'in_progress' : 'completed',
      description: 'Inspect the current source',
      blockedBy: [],
      blocks: [],
      completionRequirements: [{ key: 'verify replay identity', kind: 'text' }],
      executionIds: [`execution-${index}`],
    }));
    authority.executions = Array.from({ length: 42 }, (_, index) => ({
      id: `execution-${index}`,
      taskId: `task-${index}`,
      generation: 1,
      mode: 'direct',
      status: 'completed',
      result: {
        disposition: 'completed',
        summary: 'Checked',
        resultRef: `session://tool-outputs/result-${index}.json`,
        resultHash: 'b'.repeat(64),
      },
    }));
    io.list.mockReturnValue(Array.from({ length: 420 }, (_, index) => `session://tool-outputs/result-${index}.json`));
    authority.investigation = Array.from({ length: 150 }, (_, index) => ({
      manifest: {
        artifactId: `record-${index}`,
        kind: 'evidence',
        status: 'draft',
        title: `Source ${index}`,
        sourceRefs: Array.from({ length: 5 }, (_, source) => ({
          uri: `session://tool-outputs/source-${index}-${source}.json`,
          hash: 'c'.repeat(64),
        })),
      },
      record: { body: `original evidence ${index}` },
      contentUri: `session://investigation/records/record-${index}.json`,
      contentHash: 'd'.repeat(64),
    }));
    const saved = await saveCompactionAuthoritySource('session', []);
    const context = JSON.parse(saved.context);
    expect(saved.context.length).toBeLessThan(96_000);
    expect(context.authorityArchive).toBe(saved.uri);
    expect(context.indexCoverage.complete).toBe(false);
    expect(context.indexCoverage.artifactRefs.total).toBe(420);
    expect(saved.artifactRefs).toHaveLength(420);
    expect(context.indexCoverage.investigation.total).toBe(150);
    expect(context.tasks.some((task: { id: string }) => task.id === 'task-41')).toBe(true);
    const envelope = JSON.parse(io.write.mock.calls.at(-1)![2] as string);
    const original = JSON.parse(envelope.chunks.join(''));
    expect(original.fullAuthorityState.artifactRefs).toHaveLength(420);
    expect(original.fullAuthorityState.investigation).toHaveLength(150);
    expect(original.fullAuthorityState.investigation[149].record.body).toBe('original evidence 149');
  });

  it('keeps recorded open checks and Challenge follow-ups as content even when the record index is trimmed', async () => {
    const record = (artifactId: string, kind: string, status: string, createdAt: string, body: unknown) => ({
      manifest: {
        artifactId,
        kind,
        status,
        title: artifactId,
        createdAt,
        sourceRefs: Array.from({ length: 5 }, (_, source) => ({
          uri: `session://tool-outputs/${artifactId}-${source}.json`,
          hash: 'c'.repeat(64),
        })),
      },
      record: body,
      contentUri: `session://investigation/records/${artifactId}.json`,
      contentHash: 'e'.repeat(64),
    });
    authority.investigation = [
      ...Array.from({ length: 150 }, (_, index) =>
        record(`ev-${index}`, 'evidence', 'draft', '2026-11-10T00:00:00Z', { body: 'x'.repeat(400) }),
      ),
      record('cp-old', 'checkpoint', 'superseded', '2026-11-11T09:00:00Z', {
        checkpointId: 'cp-old',
        unresolvedFrontier: 'stale frontier',
      }),
      record('cp-1', 'checkpoint', 'ready', '2026-11-11T08:00:00Z', {
        checkpointId: 'cp-1',
        unresolvedFrontier: 'Compare the draw-call overlay with the candidate rectangle.',
      }),
      record('ch-1', 'challenge', 'ready', '2026-11-11T08:30:00Z', {
        challengeId: 'ch-1',
        targetRef: { type: 'claim', id: 'anchor' },
        statement: 'Anchor unproven.',
        requiredFollowUp: 'Read native values around the candidate.',
        status: 'open',
      }),
      record('ch-2', 'challenge', 'ready', '2026-11-11T08:31:00Z', {
        challengeId: 'ch-2',
        targetRef: { type: 'claim', id: 'old' },
        statement: 'Done.',
        status: 'resolved',
      }),
    ];
    io.list.mockReturnValue(Array.from({ length: 420 }, (_, index) => `session://tool-outputs/result-${index}.json`));
    const context = JSON.parse((await saveCompactionAuthoritySource('session', [])).context);
    expect(context.indexCoverage.complete).toBe(false);
    expect(context.openInvestigationWork).toEqual({
      frontier: { checkpointId: 'cp-1', text: 'Compare the draw-call overlay with the candidate rectangle.' },
      challenges: [
        { challengeId: 'ch-1', target: 'claim anchor', followUp: 'Read native values around the candidate.' },
      ],
      omittedChallenges: 0,
    });
  });
});

it('archives original images as native readable references and excludes private provider state', async () => {
  const messages = [
    {
      role: 'user' as const,
      content: [
        { type: 'image' as const, data: Buffer.from('original-image').toString('base64'), mimeType: 'image/png' },
      ],
      timestamp: 1,
    },
    {
      role: 'assistant' as const,
      content: [
        { type: 'thinking' as const, thinking: 'private reasoning' },
        { type: 'text' as const, text: 'Hypothesis only' },
      ],
      providerState: { opaque: 'do-not-expose' },
      timestamp: 2,
    },
  ] as never;
  const saved = await saveCompactionAuthoritySource('session', messages);
  expect(io.write.mock.calls[0][2]).toEqual(Buffer.from('original-image'));
  expect(saved.context).toContain('media-');
  const manifest = JSON.parse(io.write.mock.calls.at(-1)![2] as string);
  const recovered = manifest.chunks.join('');
  expect(recovered).toContain('Image: session://tool-outputs/media-');
  expect(recovered).toContain('Hypothesis only');
  expect(recovered).not.toContain('private reasoning');
  expect(recovered).not.toContain('do-not-expose');
});

it('recovers a split source only after checking each current part hash', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-compaction-source-'));
  const paths = new Map<string, string>();
  try {
    io.write.mockImplementation((_owner, uri: string, content: string | Buffer) => {
      const target = path.join(directory, uri.split('/').at(-1)!);
      fs.writeFileSync(target, content);
      paths.set(uri, target);
      return { hash: crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex') };
    });
    io.resolve.mockImplementation((_owner, uri: string) => ({ absolutePath: paths.get(uri) }));
    io.loadSync.mockImplementation((_owner, uri: string, options?: { expectedHash?: string }) => {
      const target = paths.get(uri);
      if (!target) throw new Error('missing source');
      const bytes = fs.readFileSync(target);
      const hash = crypto.createHash('sha256').update(bytes).digest('hex');
      if (options?.expectedHash && options.expectedHash !== hash) throw new Error('hash mismatch');
      return { hash, bytes };
    });
    const messages = Array.from({ length: 1500 }, (_, index) => ({
      role: 'user' as const,
      content: `${index}: ${'x'.repeat(800)}`,
      timestamp: index,
    }));
    const saved = await saveCompactionAuthoritySource('session', messages);
    expect(saved.parts.length).toBeGreaterThan(1);
    expect(await readCompactionAuthorityJournal('session', saved.uri, saved.hash)).toEqual(
      projectCompactionJournalMessages('session', messages),
    );
    io.list.mockReturnValue([saved.uri]);
    const nextMessages = [
      ...messages,
      { role: 'user' as const, content: 'Only the new tail belongs in this source', timestamp: 1501 },
    ];
    const files = (uris: Array<{ uri: string }>) => uris.map(({ uri }) => uri).sort();
    const filesRead = () => io.loadSync.mock.calls.map((call) => call[1] as string).sort();
    io.loadSync.mockClear();
    const next = await saveCompactionAuthoritySource('session', nextMessages);
    // The earlier segment is read once: for the hash it is linked by and for the messages it holds.
    expect(filesRead()).toEqual(files([saved, ...saved.parts]));
    expect(next.journalPrefix).toEqual({ uri: saved.uri, hash: saved.hash, count: messages.length });
    expect(next.parts).toEqual([]);
    const nextEnvelope = JSON.parse(fs.readFileSync(paths.get(next.uri)!, 'utf8')) as { chunks: string[] };
    const nextSource = JSON.parse(nextEnvelope.chunks.join('')) as {
      journalPrefix: { count: number };
      journalMessages: unknown[];
    };
    expect(nextSource.journalPrefix.count).toBe(messages.length);
    expect(nextSource.journalMessages).toHaveLength(1);
    expect(await readCompactionAuthorityJournal('session', next.uri, next.hash)).toEqual(
      projectCompactionJournalMessages('session', nextMessages),
    );
    io.loadSync.mockClear();
    await expect(verifyCompactionAuthoritySource('session', next)).resolves.toBeUndefined();
    expect(filesRead()).toEqual(files([next, saved, ...saved.parts]));
    const tamperedPart = paths.get(saved.parts[0].uri)!;
    fs.appendFileSync(tamperedPart, 'changed');
    await expect(readCompactionAuthorityJournal('session', saved.uri, saved.hash)).rejects.toThrow('hash mismatch');
    await expect(readCompactionAuthorityJournal('session', next.uri, next.hash)).rejects.toThrow('hash mismatch');
    await expect(verifyCompactionAuthoritySource('session', next)).rejects.toThrow('hash mismatch');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('indexes media by canonical #N across chained checkpoints and reads one original message back by that #N', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-compaction-source-'));
  const paths = new Map<string, string>();
  const sha = (target: string) => crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
  try {
    io.write.mockImplementation((_owner, uri: string, content: string | Buffer) => {
      const target = path.join(directory, uri.split('/').at(-1)!);
      fs.writeFileSync(target, content);
      paths.set(uri, target);
      return { hash: sha(target) };
    });
    io.resolve.mockImplementation((_owner, uri: string) => ({
      absolutePath: paths.get(uri) ?? path.join(directory, 'absent'),
    }));
    io.loadSync.mockImplementation((_owner, uri: string, options?: { expectedHash?: string }) => {
      const target = paths.get(uri);
      if (!target) throw new Error('missing source');
      if (options?.expectedHash && options.expectedHash !== sha(target)) throw new Error('hash mismatch');
      return { hash: sha(target), bytes: fs.readFileSync(target) };
    });
    const first = [
      { role: 'user' as const, content: 'Find why the hair turns white.', timestamp: 1 },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Reading the frame.' }], timestamp: 2 },
    ] as never as Message[];
    const saved = await saveCompactionAuthoritySource('session', first);
    io.list.mockReturnValue([saved.uri]);
    const screenshot = {
      role: 'toolResult' as const,
      toolName: 'gpu_thumbnail',
      toolCallId: 'thumb',
      isError: false,
      content: [{ type: 'image' as const, data: Buffer.from('white-dot').toString('base64'), mimeType: 'image/png' }],
      timestamp: 3,
    };
    const next = await saveCompactionAuthoritySource('session', [...first, screenshot] as never as Message[]);

    expect(next.journalPrefix?.count).toBe(2);
    const media = (JSON.parse(next.context) as { media: Array<{ messageIndex: number; uri: string }> }).media;
    expect(media).toEqual([expect.objectContaining({ messageIndex: 2, blockIndex: 0 })]);
    const read = await readArchivedJournalMessage('session', next.uri, next.hash, 2);
    expect(read).toMatchObject({ index: 2, total: 3, truncated: false });
    expect(JSON.stringify(read.message)).toContain(`Image: ${media[0]!.uri} sha256:`);
    expect((await readArchivedJournalMessage('session', next.uri, `sha256:${next.hash}`, 0)).message).toEqual(first[0]);
    await expect(readArchivedJournalMessage('session', next.uri, next.hash, 3)).rejects.toThrow('#0..#2');
    await expect(readArchivedJournalMessage('session', next.uri, undefined, 0)).rejects.toThrow('expectedHash');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('rejects an archived source whose journal is not the projection this module wrote', async () => {
  const chunks = [JSON.stringify({ journalMessages: 'not a journal', media: [] })];
  io.loadSync.mockReturnValue({
    hash: 'a'.repeat(64),
    bytes: Buffer.from(JSON.stringify({ encoding: 'json-chunks', chunks })),
  });
  const uri = 'session://tool-outputs/compaction-authority/source.json';
  await expect(readCompactionAuthorityJournal('session', uri, 'a'.repeat(64))).rejects.toMatchObject({
    code: 'CONTEXT_WINDOW_INVALID',
  });
});
