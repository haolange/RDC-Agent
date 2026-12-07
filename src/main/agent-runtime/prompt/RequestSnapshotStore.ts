import fs from 'fs';
import path from 'path';
import { childScopePrefix } from '@shared/utils/executionScope';
import { AppError } from '@shared/errors/appError';
import { generateShortId } from '@shared/utils/id';
import { renameWithRetrySync } from '../../platform/fileRename';
import { parseJsonWith, readValidatedSync } from '../../runtime/atomicFile';
import { appPathService } from '../../runtime/AppPathService';
import { schemaValidationError } from '../../runtime/storedDocument';
import { storageCounters } from '../../runtime/storageCounters';
import { readRequestUsage } from './RequestUsageSnapshot';
import { BLOBS_DIRECTORY, RequestSnapshotBlobs } from './requestSnapshotBlobs';
import { encodePart } from './requestSnapshotParts';
import {
  CompletionSchema,
  MailboxDeliveriesSchema,
  PromptSegmentsSchema,
  RequestManifestSchema,
  type MailboxDeliveries,
  type RequestManifest,
  type StoredRequestManifest,
} from './requestSnapshotSchema';
import type { ZodType } from 'zod';
import type { PromptPlan, RequestEnvelopeSnapshot } from '@shared/types/rdcRuntime';

const safeSegment = (value: string): string => value.replace(/[^a-zA-Z0-9._-]/g, '-');

/** Where `clear` moves the scopes it deletes; a clear that did not finish is finished by the next one. */
const CLEARED_DIRECTORY = '.cleared';

const completionPath = (manifestPath: string): string => manifestPath.replace(/\.json$/u, '.completion.meta');

/** A stored request: its manifest, and its parts read on demand. */
export interface StoredRequest {
  manifest: StoredRequestManifest;
  /** One of the request's parts, checked against its hash and validated with `schema`. */
  part<T>(hash: string, schema: ZodType<T>): T;
}

/**
 * A manifest whose JSON is damaged is `STORAGE_CORRUPT`; one written in another format, such as a request stored
 * whole, is `STORAGE_SCHEMA`, naming the file and leaving it as it is.
 */
function readManifest(file: string): StoredRequestManifest | null {
  const document = readValidatedSync(
    file,
    parseJsonWith((value) => value),
  );
  if (document === null) return null;
  const manifest = RequestManifestSchema.safeParse(document);
  if (!manifest.success) throw schemaValidationError(file, manifest.error.issues);
  const completion = readValidatedSync(completionPath(file), parseJsonWith(CompletionSchema.parse));
  return completion ? { ...manifest.data, ...completion } : manifest.data;
}

async function directoryBytes(directory: string): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  const sizes = await Promise.all(
    entries.map(async (entry) => {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) return directoryBytes(target);
      return entry.isFile() ? (await fs.promises.stat(target)).size : 0;
    }),
  );
  return sizes.reduce((total, size) => total + size, 0);
}

export class RequestSnapshotStore {
  private readonly blobs = new RequestSnapshotBlobs();
  private readonly promptSegmentsCache = new Map<string, { stamp: string; segments: PromptPlan['segments'] }>();
  /** The segments part each turn directory's `prompt-segments.meta` holds, as this process last wrote it. */
  private readonly writtenSegments = new Map<string, string>();
  /**
   * Each scope's committed mailbox deliveries, read from disk once and then kept by `write`, the only writer. Every
   * provider request asks for them, and reading them back meant one stat per request the scope ever made.
   */
  private readonly mailboxDeliveries = new Map<string, MailboxDeliveries>();

  constructor(private readonly explicitRootPath?: string) {}

  private get rootPath(): string {
    return this.explicitRootPath ?? appPathService.getAppStatePaths().llmCallsPath;
  }

  nextCallIndex(sessionId: string | undefined, turnId: string | undefined): number {
    const dir = this.turnPath(sessionId, turnId);
    if (!fs.existsSync(dir)) return 1;
    return fs.readdirSync(dir).filter((entry) => entry.endsWith('.json')).length + 1;
  }

  readUsage(scopeId: string) {
    return readRequestUsage(this.rootPath, scopeId);
  }

  /** Delete the owning session and every nested child scope after their producers have stopped. */
  removeSession(sessionId: string): void {
    const base = this.rootPath;
    if (!fs.existsSync(base)) return;
    const own = safeSegment(sessionId);
    const childPrefix = safeSegment(childScopePrefix(sessionId));
    const entries = fs
      .readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.name === own || entry.name.startsWith(childPrefix));
    if (entries.some((entry) => !entry.isDirectory())) throw new AppError('REQUEST_SNAPSHOT_SCOPE_NOT_DIRECTORY');
    const scopePaths = entries.map((entry) => path.join(base, entry.name));
    for (const scopePath of scopePaths) fs.rmSync(scopePath, { recursive: true, force: true });
    this.forgetScopes(scopePaths);
  }

  /** The bytes every stored request of every session occupies. */
  occupiedBytes(): Promise<number> {
    return directoryBytes(this.rootPath);
  }

  /**
   * Deletes every stored request of every session. Context reports of earlier requests go with them; a turn that
   * sends another request stores it afresh. The caller makes sure no request is being made.
   *
   * The scopes are moved into `.cleared` in one synchronous step, so no request is written while some of its scope
   * is gone, and what this store remembers of them is forgotten in the same step; the moved files are then deleted
   * off the main thread. A move Windows still refuses after its retries fails the clear, leaving what was not yet
   * moved as it was.
   */
  async clear(): Promise<void> {
    const base = this.rootPath;
    const cleared = path.join(base, CLEARED_DIRECTORY);
    const scopes = fs.existsSync(base) ? fs.readdirSync(base).filter((name) => name !== CLEARED_DIRECTORY) : [];
    try {
      const destination = path.join(cleared, generateShortId());
      if (scopes.length > 0) fs.mkdirSync(destination, { recursive: true });
      for (const name of scopes) renameWithRetrySync(path.join(base, name), path.join(destination, name));
    } finally {
      this.blobs.forgetAll();
      this.promptSegmentsCache.clear();
      this.writtenSegments.clear();
      this.mailboxDeliveries.clear();
    }
    await fs.promises.rm(cleared, { recursive: true, force: true });
  }

  write(snapshot: RequestEnvelopeSnapshot): void {
    const scopePath = this.scopePath(snapshot.sessionId);
    const dir = path.join(scopePath, safeSegment(snapshot.turnId || 'no-turn'));
    fs.mkdirSync(dir, { recursive: true });
    const name = `${String(snapshot.callIndex).padStart(3, '0')}-${safeSegment(snapshot.id)}`;
    let parts = 0;
    let newParts = 0;
    let newPartBytes = 0;
    const ref = (value: unknown): string => {
      const part = encodePart(value);
      const written = this.blobs.store(scopePath, part);
      parts += 1;
      if (written > 0) newParts += 1;
      newPartBytes += written;
      return part.hash;
    };
    const { segments, systemPrompt, ...promptPlan } = snapshot.promptPlan;
    const segmentsRef = ref(segments);
    const manifest: RequestManifest = {
      id: snapshot.id,
      createdAt: snapshot.createdAt,
      ...(snapshot.sessionId !== undefined ? { sessionId: snapshot.sessionId } : {}),
      ...(snapshot.turnId !== undefined ? { turnId: snapshot.turnId } : {}),
      callIndex: snapshot.callIndex,
      route: snapshot.route,
      requestPlan: ref(snapshot.requestPlan),
      promptPlan: {
        id: promptPlan.id,
        segments: segmentsRef,
        systemPrompt: ref(systemPrompt),
        totalTokenEstimate: promptPlan.totalTokenEstimate,
        stablePrefix: promptPlan.stablePrefix,
        diagnostics: promptPlan.diagnostics,
      },
      messages: snapshot.messages.map(ref),
      ...(snapshot.mailboxDeliveries ? { mailboxDeliveries: snapshot.mailboxDeliveries } : {}),
      tools: ref(snapshot.tools),
      controls: ref(snapshot.controls),
      reasoning: snapshot.reasoning,
      cache: snapshot.cache,
      redactions: snapshot.redactions,
      composition: snapshot.composition,
    };
    const manifestJson = JSON.stringify(manifest);
    fs.writeFileSync(path.join(dir, `${name}.json`), manifestJson, 'utf8');
    // The right rail needs only the frozen PromptPlan segments; a turn's requests mostly share them, so the turn's
    // projection is written again only when they change.
    if (this.writtenSegments.get(dir) !== segmentsRef) {
      fs.writeFileSync(path.join(dir, 'prompt-segments.meta'), encodePart(segments).json, 'utf8');
      this.writtenSegments.set(dir, segmentsRef);
    }
    const deliveries = snapshot.mailboxDeliveries ?? [];
    fs.writeFileSync(path.join(dir, `${name}.mailbox.meta`), JSON.stringify(deliveries), 'utf8');
    this.mailboxDeliveries.get(scopePath)?.push(...deliveries);
    storageCounters.requestSnapshotWritten({
      at: Date.now(),
      manifestBytes: Buffer.byteLength(manifestJson),
      parts,
      newParts,
      newPartBytes,
    });
  }

  listPromptSegments(sessionId: string): PromptPlan['segments'] {
    const base = this.scopePath(sessionId);
    if (!fs.existsSync(base)) return [];
    const segments: PromptPlan['segments'] = [];
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === BLOBS_DIRECTORY) continue;
      const file = path.join(base, entry.name, 'prompt-segments.meta');
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      const stamp = `${stat.size}:${stat.mtimeMs}`;
      let cached = this.promptSegmentsCache.get(file);
      if (!cached || cached.stamp !== stamp) {
        const read = readValidatedSync(file, parseJsonWith(PromptSegmentsSchema.parse));
        if (!read) continue;
        cached = { stamp, segments: read };
        this.promptSegmentsCache.set(file, cached);
      }
      segments.push(...cached.segments);
    }
    return segments;
  }

  listMailboxDeliveries(sessionId: string): readonly MailboxDeliveries[number][] {
    const scopePath = this.scopePath(sessionId);
    let deliveries = this.mailboxDeliveries.get(scopePath);
    if (!deliveries) {
      deliveries = readMailboxDeliveries(scopePath);
      this.mailboxDeliveries.set(scopePath, deliveries);
    }
    return deliveries;
  }

  complete(
    snapshotId: string,
    sessionId: string | undefined,
    turnId: string | undefined,
    usage: RequestEnvelopeSnapshot['usage'],
    reasoningEvents?: RequestEnvelopeSnapshot['reasoningEvents'],
  ): void {
    const manifestPath = this.findManifestPath(snapshotId, sessionId, turnId);
    if (!manifestPath) return;
    const completion = CompletionSchema.parse({
      completedAt: new Date().toISOString(),
      usage,
      ...(reasoningEvents ? { reasoningEvents } : {}),
    });
    fs.writeFileSync(completionPath(manifestPath), JSON.stringify(completion), 'utf8');
  }

  read(sessionId: string, turnId: string, snapshotId: string): StoredRequest | null {
    const manifestPath = this.findManifestPath(snapshotId, sessionId, turnId);
    const manifest = manifestPath ? readManifest(manifestPath) : null;
    if (!manifest) return null;
    const scopePath = this.scopePath(sessionId);
    return { manifest, part: (hash, schema) => this.blobs.read(scopePath, hash, schema) };
  }

  private scopePath(sessionId: string | undefined): string {
    return path.join(this.rootPath, safeSegment(sessionId || 'no-session'));
  }

  private turnPath(sessionId?: string, turnId?: string): string {
    return path.join(this.scopePath(sessionId), safeSegment(turnId || 'no-turn'));
  }

  private findManifestPath(snapshotId: string, sessionId?: string, turnId?: string): string | null {
    const dir = this.turnPath(sessionId, turnId);
    if (!fs.existsSync(dir)) return null;
    const suffix = `-${safeSegment(snapshotId)}.json`;
    const fileName = fs.readdirSync(dir).find((entry) => entry.endsWith(suffix));
    return fileName ? path.join(dir, fileName) : null;
  }

  private forgetScopes(scopePaths: readonly string[]): void {
    this.blobs.forget(scopePaths);
    const under = (key: string) => scopePaths.some((scopePath) => key.startsWith(`${scopePath}${path.sep}`));
    for (const key of this.promptSegmentsCache.keys()) if (under(key)) this.promptSegmentsCache.delete(key);
    for (const key of this.writtenSegments.keys()) if (under(key)) this.writtenSegments.delete(key);
    for (const scopePath of scopePaths) this.mailboxDeliveries.delete(scopePath);
  }
}

/** A scope's committed mailbox deliveries as its requests recorded them, turn by turn, in request order. */
function readMailboxDeliveries(scopePath: string): MailboxDeliveries {
  if (!fs.existsSync(scopePath)) return [];
  const deliveries: MailboxDeliveries = [];
  for (const entry of fs.readdirSync(scopePath, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === BLOBS_DIRECTORY) continue;
    const dir = path.join(scopePath, entry.name);
    for (const name of fs
      .readdirSync(dir)
      .filter((value) => value.endsWith('.mailbox.meta'))
      .sort()) {
      const values = readValidatedSync(path.join(dir, name), parseJsonWith(MailboxDeliveriesSchema.parse));
      if (values) deliveries.push(...values);
    }
  }
  return deliveries;
}

export const requestSnapshotStore = new RequestSnapshotStore();
