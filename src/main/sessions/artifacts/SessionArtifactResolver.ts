/**
 * SessionArtifactResolver — session:// 所有权 / realpath / 配额 / MIME / hash / 原子写。
 * 不走 workspace safeResolvePath，也不进入 attachments 自动授权。
 */

import * as fs from 'fs';
import * as path from 'path';
import { generateShortId } from '@shared/utils/id';
import { normalizeSha256, sha256Hex } from '../../runtime/contentHash';
import { statToken } from '../../runtime/fileIdentity';
import { StorageIo } from '../../runtime/StorageIo';
import { sessionRecordStore } from '../store/sessionStores';
import { renameWithRetrySync } from '../../platform/fileRename';
import { artifactHashMismatch, parseSessionArtifactUri, SessionArtifactError } from './sessionArtifactContract';
import { SESSION_ARTIFACT_CATEGORIES } from './sessionArtifactContract';
import {
  formatSessionArtifactUri,
  isSessionArtifactizedEnvelope,
  SESSION_ARTIFACT_ALLOWED_MIME_SET,
  SESSION_ARTIFACT_MAX_FILE_BYTES,
  SESSION_ARTIFACT_MAX_IMAGE_BYTES,
  SESSION_ARTIFACT_MAX_SESSION_BYTES,
  SESSION_ARTIFACT_MAX_TOOL_OUTPUT_FILES,
  SESSION_ARTIFACT_ROOT_DIR,
} from './sessionArtifactContract';
import {
  getSessionArtifactQuotaSnapshot,
  isSessionArtifactTempFile,
  replaceSessionArtifactQuotaFromDisk,
  reserveSessionArtifactQuota,
  releaseSessionArtifactReservation,
  type SessionArtifactQuotaSnapshot,
  type SessionArtifactReservation,
} from './SessionArtifactQuota';
import type { ParsedSessionArtifactUri, SessionArtifactCategory } from './sessionArtifactContract';
import type { SessionArtifactSourceRef } from './sessionArtifactContract';

const EXECUTABLE_EXTENSIONS = new Set([
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.com',
  '.msi',
  '.bat',
  '.cmd',
  '.ps1',
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.app',
  '.scr',
  '.pif',
  '.cpl',
]);

const MIME_BY_EXTENSION: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.yml': 'text/yaml',
  '.yaml': 'text/yaml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

export interface SessionArtifactResolverDeps {
  resolveSessionPath?: (sessionId: string) => string | null;
  io?: StorageIo;
  maxFileBytes?: number;
  maxSessionBytes?: number;
  maxToolOutputFiles?: number;
}

export interface SessionArtifactResolved {
  sessionId: string;
  sessionPath: string;
  category: SessionArtifactCategory;
  relativePath: string;
  uri: string;
  absolutePath: string;
  categoryRoot: string;
  artifactsRoot: string;
}

/** A whole artifact that passed every read check; `artifactPage` shows a page, search or JSON view of it. */
export interface SessionArtifactLoad {
  uri: string;
  category: SessionArtifactCategory;
  relativePath: string;
  absolutePath: string;
  /** The file's identity before the read, so a change made meanwhile shows as a different file next time. */
  identity: string;
  bytes: Buffer;
  /** The hash the artifact is cited by: a tool-result envelope's payload hash, else the file's own. */
  hash: string;
  /** The hash of exactly these bytes, for a reader that pins a file rather than what it declares. */
  fileHash: string;
  /** The cited content's type and length: an envelope's payload, else the file itself. */
  mimeType: string;
  size: number;
  fileMimeType: string;
  owner?: string;
  source?: SessionArtifactSourceRef;
}

interface SessionArtifactLoadOptions {
  expectedHash?: string;
}

export interface SessionArtifactWriteResult {
  uri: string;
  category: SessionArtifactCategory;
  relativePath: string;
  mimeType: string;
  hash: string;
  bytes: number;
}

export interface SessionArtifactCapacity {
  usage: SessionArtifactQuotaSnapshot;
  limits: { maxFileBytes: number; maxImageBytes: number; maxSessionBytes: number; maxToolOutputFiles: number };
  remaining: { bytes: number; toolOutputFiles: number };
  isReservation: false;
}

function defaultResolveSessionPath(sessionId: string): string | null {
  try {
    const session = sessionRecordStore.readSession(sessionId);
    const sessionPath = session?.sessionPath.trim();
    return sessionPath || null;
  } catch {
    return null;
  }
}

function isWithinRoot(target: string, root: string): boolean {
  const resolvedRoot = path.resolve(root);
  const rel = path.relative(resolvedRoot, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertNoSymlinkPath(target: string): void {
  let current = path.resolve(target);
  while (fs.existsSync(current)) {
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) {
      throw new SessionArtifactError(
        'ARTIFACT_SYMLINK_REJECTED',
        `refusing to follow symlink/reparse path ${current}.`,
      );
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function assertNoHardlinkFile(target: string, stat?: fs.Stats): void {
  const fileStat = stat ?? fs.lstatSync(target);
  if (fileStat.isSymbolicLink()) {
    throw new SessionArtifactError('ARTIFACT_SYMLINK_REJECTED', `refusing to follow symlink/reparse path ${target}.`);
  }
  if (fileStat.isFile() && fileStat.nlink > 1) {
    throw new SessionArtifactError(
      'ARTIFACT_HARDLINK_REJECTED',
      `refusing hardlinked file ${target} (nlink=${fileStat.nlink}).`,
    );
  }
}

function realpathExistingAncestor(target: string): string {
  let current = path.resolve(target);
  const missing: string[] = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.unshift(path.basename(current));
    current = parent;
  }
  if (fs.existsSync(current)) {
    assertNoSymlinkPath(current);
    current = fs.realpathSync.native(current);
  }
  for (const part of missing) {
    current = path.join(current, part);
  }
  return path.resolve(current);
}

function isPng(bytes: Buffer): boolean {
  return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
}

function isJpeg(bytes: Buffer): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

function isGif(bytes: Buffer): boolean {
  return (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  );
}

function isWebp(bytes: Buffer): boolean {
  return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
}

function isSvg(bytes: Buffer): boolean {
  const head = bytes.subarray(0, Math.min(bytes.length, 512)).toString('utf8').trimStart().toLowerCase();
  return head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'));
}

function isPe(bytes: Buffer): boolean {
  return bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a;
}

function isElf(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46;
}

function isRdoc(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x44 && bytes[2] === 0x4f && bytes[3] === 0x43;
}

function detectImageMagicMime(bytes: Buffer): string | null {
  if (isPng(bytes)) return 'image/png';
  if (isJpeg(bytes)) return 'image/jpeg';
  if (isGif(bytes)) return 'image/gif';
  if (isWebp(bytes)) return 'image/webp';
  return null;
}

function looksLikeUtf8Text(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  try {
    return Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);
  } catch {
    return false;
  }
}

function walkFiles(root: string, visitor: (filePath: string, stat: fs.Stats) => void): void {
  if (!fs.existsSync(root)) {
    return;
  }
  assertNoSymlinkPath(root);
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (!fs.existsSync(current)) continue;
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) {
      throw new SessionArtifactError('ARTIFACT_SYMLINK_REJECTED', current);
    }
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(current)) {
        stack.push(path.join(current, entry));
      }
      continue;
    }
    if (stat.isFile()) visitor(current, stat);
  }
}

function extractEnvelopeMeta(
  bytes: Buffer,
  mimeType: string,
): {
  owner?: string;
  source?: SessionArtifactSourceRef;
  hash?: string;
  bytes?: number;
  mimeType?: string;
} {
  if (mimeType !== 'application/json') return {};
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    if (!isSessionArtifactizedEnvelope(parsed)) return {};
    return {
      owner: parsed.owner,
      source: parsed.source,
      hash: parsed.hash.toLowerCase(),
      bytes: parsed.size,
      mimeType: parsed.mime,
    };
  } catch {
    return {};
  }
}

/** A file that is not there reads as no stat; any other failure is the caller's. */
function missingFile(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error;
  return undefined;
}

export class SessionArtifactResolver {
  private readonly resolveSessionPath: (sessionId: string) => string | null;
  private readonly io: StorageIo;
  private readonly maxFileBytes: number;
  private readonly maxImageBytes: number;
  private readonly maxSessionBytes: number;
  private readonly maxToolOutputFiles: number;
  private readonly reconciledSessionIds = new Set<string>();
  private readonly reconcilingSessionIds = new Set<string>();

  constructor(deps: SessionArtifactResolverDeps = {}) {
    this.resolveSessionPath = deps.resolveSessionPath ?? defaultResolveSessionPath;
    this.io = deps.io ?? new StorageIo();
    this.maxFileBytes = deps.maxFileBytes ?? SESSION_ARTIFACT_MAX_FILE_BYTES;
    this.maxImageBytes = deps.maxFileBytes ?? SESSION_ARTIFACT_MAX_IMAGE_BYTES;
    this.maxSessionBytes = deps.maxSessionBytes ?? SESSION_ARTIFACT_MAX_SESSION_BYTES;
    this.maxToolOutputFiles = deps.maxToolOutputFiles ?? SESSION_ARTIFACT_MAX_TOOL_OUTPUT_FILES;
  }

  /**
   * Process-local first-touch reconcile. Sweeps leftover `*.tmp` and replaces
   * leaked reservations with disk truth. Idempotent per session on this instance.
   */
  ensureReconciled(sessionId: string | null | undefined): void {
    if (!sessionId?.trim()) {
      throw new SessionArtifactError('ARTIFACT_SESSION_DENIED', 'an owning session is required.');
    }
    const owningSessionId = sessionId.trim();
    if (this.reconciledSessionIds.has(owningSessionId) || this.reconcilingSessionIds.has(owningSessionId)) {
      return;
    }
    this.reconcilingSessionIds.add(owningSessionId);
    try {
      const artifactsRoot = this.artifactsRootFor(owningSessionId);
      if (fs.existsSync(artifactsRoot)) {
        this.reconcileUsage(owningSessionId);
      }
      this.reconciledSessionIds.add(owningSessionId);
    } finally {
      this.reconcilingSessionIds.delete(owningSessionId);
    }
  }

  resetReconcileState(): void {
    this.reconciledSessionIds.clear();
    this.reconcilingSessionIds.clear();
  }

  parse(uri: string): ParsedSessionArtifactUri {
    return parseSessionArtifactUri(uri);
  }

  resolve(sessionId: string | null | undefined, uri: string): SessionArtifactResolved {
    if (!sessionId?.trim()) {
      throw new SessionArtifactError('ARTIFACT_SESSION_DENIED', 'an owning session is required.');
    }
    const owningSessionId = sessionId.trim();
    const sessionPath = this.resolveSessionPath(owningSessionId);
    if (!sessionPath) {
      throw new SessionArtifactError('ARTIFACT_SESSION_DENIED', `session not found: ${owningSessionId}`);
    }
    this.ensureReconciled(owningSessionId);
    const parsed = parseSessionArtifactUri(uri);
    const resolvedSession = path.resolve(sessionPath);
    if (!fs.existsSync(resolvedSession)) {
      throw new SessionArtifactError('ARTIFACT_SESSION_DENIED', `session path missing: ${owningSessionId}`);
    }
    assertNoSymlinkPath(resolvedSession);
    const realSession = fs.realpathSync.native(resolvedSession);
    const artifactsRoot = path.join(realSession, SESSION_ARTIFACT_ROOT_DIR);
    const categoryRoot = path.join(artifactsRoot, parsed.category);
    const lexical = path.resolve(categoryRoot, parsed.relativePath);
    if (!isWithinRoot(lexical, categoryRoot) || !isWithinRoot(lexical, realSession)) {
      throw new SessionArtifactError('ARTIFACT_PATH_ESCAPE', 'lexical path escaped the owning session.');
    }
    const resolved = realpathExistingAncestor(lexical);
    if (!isWithinRoot(resolved, categoryRoot) || !isWithinRoot(resolved, realSession)) {
      throw new SessionArtifactError('ARTIFACT_PATH_ESCAPE', 'resolved path escaped the owning session.');
    }
    assertNoSymlinkPath(resolved);
    return {
      sessionId: owningSessionId,
      sessionPath: realSession,
      category: parsed.category,
      relativePath: parsed.relativePath,
      uri: formatSessionArtifactUri(parsed.category, parsed.relativePath),
      absolutePath: resolved,
      categoryRoot,
      artifactsRoot,
    };
  }

  /** A whole artifact, its bytes fetched without blocking the event loop. */
  async load(
    sessionId: string | null | undefined,
    uri: string,
    options?: SessionArtifactLoadOptions,
  ): Promise<SessionArtifactLoad> {
    const resolved = this.resolve(sessionId, uri);
    const stat = await fs.promises.lstat(resolved.absolutePath).catch(missingFile);
    const identity = this.admitFile(resolved, stat);
    return this.admitBytes(resolved, identity, await fs.promises.readFile(resolved.absolutePath), options);
  }

  /** `load` for a step that must finish in one go: a signed receipt, a permission check, a check before a commit. */
  loadSync(
    sessionId: string | null | undefined,
    uri: string,
    options?: SessionArtifactLoadOptions,
  ): SessionArtifactLoad {
    const resolved = this.resolve(sessionId, uri);
    const identity = this.admitFile(resolved, fs.lstatSync(resolved.absolutePath, { throwIfNoEntry: false }));
    return this.admitBytes(resolved, identity, fs.readFileSync(resolved.absolutePath), options);
  }

  /** Refuses a file that may not be read and returns the identity it has now. */
  private admitFile(resolved: SessionArtifactResolved, stat: fs.Stats | undefined): string {
    if (!stat) {
      throw new SessionArtifactError('ARTIFACT_NOT_FOUND', resolved.uri);
    }
    if (stat.isSymbolicLink()) {
      throw new SessionArtifactError('ARTIFACT_SYMLINK_REJECTED', resolved.absolutePath);
    }
    if (!stat.isFile()) {
      throw new SessionArtifactError('ARTIFACT_NOT_FOUND', 'target is not a regular file.');
    }
    assertNoHardlinkFile(resolved.absolutePath, stat);
    const fileLimit = MIME_BY_EXTENSION[path.extname(resolved.relativePath).toLowerCase()]?.startsWith('image/')
      ? this.maxImageBytes
      : this.maxFileBytes;
    if (stat.size > fileLimit) {
      throw new SessionArtifactError('ARTIFACT_TOO_LARGE', `${stat.size} bytes exceeds ${fileLimit} bytes.`);
    }
    return statToken(stat);
  }

  /** Refuses bytes of a denied type or other than the cited ones, and describes what they are. */
  private admitBytes(
    resolved: SessionArtifactResolved,
    identity: string,
    bytes: Buffer,
    { expectedHash }: SessionArtifactLoadOptions = {},
  ): SessionArtifactLoad {
    const fileMimeType = this.assertAllowedBytes(resolved.relativePath, bytes);
    const fileHash = sha256Hex(bytes);
    const record = extractEnvelopeMeta(bytes, fileMimeType);
    const hash = record.hash ?? fileHash;
    if (expectedHash) {
      const expected = normalizeSha256(expectedHash);
      if (expected !== hash && expected !== fileHash) throw artifactHashMismatch(hash);
    }
    return {
      uri: resolved.uri,
      category: resolved.category,
      relativePath: resolved.relativePath,
      absolutePath: resolved.absolutePath,
      identity,
      bytes,
      hash,
      fileHash,
      mimeType: record.mimeType ?? fileMimeType,
      size: record.bytes ?? bytes.length,
      fileMimeType,
      owner: record.owner,
      source: record.source,
    };
  }

  write(
    sessionId: string | null | undefined,
    uri: string,
    content: Buffer | string,
    options?: { mimeType?: string; signal?: AbortSignal; onAfterReserve?: () => void },
  ): SessionArtifactWriteResult {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    let reservation: SessionArtifactReservation | null = null;
    let tempPath: string | null = null;
    let resolved: SessionArtifactResolved | null = null;
    try {
      if (options?.signal?.aborted) {
        throw new SessionArtifactError('ARTIFACT_WRITE_FAILED', 'write aborted before reserve.');
      }
      resolved = this.resolve(sessionId, uri);
      const fileLimit = detectImageMagicMime(bytes) ? this.maxImageBytes : this.maxFileBytes;
      if (bytes.length > fileLimit) {
        throw new SessionArtifactError('ARTIFACT_TOO_LARGE', `${bytes.length} bytes exceeds ${fileLimit} bytes.`);
      }
      const mimeType = this.assertAllowedBytes(resolved.relativePath, bytes, options?.mimeType);
      this.io.ensureDir(path.dirname(resolved.absolutePath));
      assertNoSymlinkPath(path.dirname(resolved.absolutePath));
      if (fs.existsSync(resolved.absolutePath)) {
        assertNoSymlinkPath(resolved.absolutePath);
        assertNoHardlinkFile(resolved.absolutePath);
      }
      const existingBytes = this.existingRegularFileBytes(resolved.absolutePath);
      const disk = this.measureDiskUsage(resolved.artifactsRoot, resolved.categoryRoot);
      const extraFiles = resolved.category === 'tool-outputs' && existingBytes === 0 ? 1 : 0;
      reservation = reserveSessionArtifactQuota({
        artifactsRoot: resolved.artifactsRoot,
        diskBytes: disk.bytes,
        diskToolOutputFiles: disk.toolOutputFiles,
        incomingBytes: bytes.length,
        existingBytes,
        extraFiles,
        maxSessionBytes: this.maxSessionBytes,
        maxToolOutputFiles: this.maxToolOutputFiles,
      });
      if (options?.signal?.aborted) {
        throw new SessionArtifactError('ARTIFACT_WRITE_FAILED', 'write aborted after reserve.');
      }
      options?.onAfterReserve?.();
      if (options?.signal?.aborted) {
        throw new SessionArtifactError('ARTIFACT_WRITE_FAILED', 'write aborted after reserve.');
      }
      tempPath = this.writeTempSibling(resolved.absolutePath, bytes);
      const staged = fs.readFileSync(tempPath);
      if (!staged.equals(bytes)) {
        throw new SessionArtifactError('ARTIFACT_WRITE_FAILED', 'temp bytes drifted before commit.');
      }
      const hash = sha256Hex(staged);
      this.atomicRename(tempPath, resolved.absolutePath);
      tempPath = null;
      assertNoSymlinkPath(resolved.absolutePath);
      assertNoHardlinkFile(resolved.absolutePath);
      if (!fs.readFileSync(resolved.absolutePath).equals(bytes)) {
        throw new SessionArtifactError('ARTIFACT_WRITE_FAILED', 'committed bytes differ from the ones written.');
      }
      releaseSessionArtifactReservation(reservation);
      reservation = null;
      return {
        uri: resolved.uri,
        category: resolved.category,
        relativePath: resolved.relativePath,
        mimeType,
        hash,
        bytes: bytes.length,
      };
    } catch (error) {
      if (tempPath && fs.existsSync(tempPath)) {
        try {
          fs.rmSync(tempPath, { force: true });
        } catch {
          /* best-effort temp cleanup */
        }
      }
      if (reservation) releaseSessionArtifactReservation(reservation);
      if (error instanceof SessionArtifactError) throw error;
      throw new SessionArtifactError('ARTIFACT_WRITE_FAILED', error instanceof Error ? error.message : String(error));
    }
  }

  reconcileUsage(sessionId: string | null | undefined): SessionArtifactQuotaSnapshot {
    const artifactsRoot = this.artifactsRootFor(sessionId);
    this.sweepTempLeftovers(artifactsRoot);
    const categoryRoot = path.join(artifactsRoot, 'tool-outputs');
    const disk = this.measureDiskUsage(artifactsRoot, categoryRoot);
    const snapshot = replaceSessionArtifactQuotaFromDisk(artifactsRoot, disk);
    if (sessionId?.trim()) {
      this.reconciledSessionIds.add(sessionId.trim());
    }
    return snapshot;
  }

  getQuotaUsage(sessionId: string | null | undefined): SessionArtifactQuotaSnapshot {
    this.ensureReconciled(sessionId);
    const artifactsRoot = this.artifactsRootFor(sessionId);
    const categoryRoot = path.join(artifactsRoot, 'tool-outputs');
    return getSessionArtifactQuotaSnapshot(artifactsRoot, this.measureDiskUsage(artifactsRoot, categoryRoot));
  }

  /** Point-in-time logical quota only; writes still reserve and validate atomically. */
  getQuotaCapacity(sessionId: string | null | undefined): SessionArtifactCapacity {
    const usage = this.getQuotaUsage(sessionId);
    return {
      usage,
      limits: {
        maxFileBytes: this.maxFileBytes,
        maxImageBytes: this.maxImageBytes,
        maxSessionBytes: this.maxSessionBytes,
        maxToolOutputFiles: this.maxToolOutputFiles,
      },
      remaining: {
        bytes: Math.max(0, this.maxSessionBytes - usage.liveBytes),
        toolOutputFiles: Math.max(0, this.maxToolOutputFiles - usage.liveToolOutputFiles),
      },
      isReservation: false,
    };
  }

  list(sessionId: string | null | undefined, category?: SessionArtifactCategory): string[] {
    this.ensureReconciled(sessionId);
    const artifactsRoot = this.artifactsRootFor(sessionId);
    if (!fs.existsSync(artifactsRoot)) return [];
    const categories: SessionArtifactCategory[] = category ? [category] : [...SESSION_ARTIFACT_CATEGORIES];
    const uris: string[] = [];
    for (const current of categories) {
      const categoryRoot = path.join(artifactsRoot, current);
      walkFiles(categoryRoot, (filePath) => {
        if (isSessionArtifactTempFile(filePath)) return;
        const relativePath = path.relative(categoryRoot, filePath).replace(/\\/g, '/');
        uris.push(formatSessionArtifactUri(current, relativePath));
      });
    }
    return uris.sort();
  }

  private assertAllowedBytes(relativePath: string, bytes: Buffer, declaredMime?: string): string {
    const ext = path.extname(relativePath).toLowerCase();
    if (ext === '.rdc' || ext === '.svg' || ext === '.exe' || EXECUTABLE_EXTENSIONS.has(ext)) {
      throw new SessionArtifactError('ARTIFACT_MIME_DENIED', `extension ${ext || '(none)'} is not allowed.`);
    }
    if (isRdoc(bytes) || isSvg(bytes) || isPe(bytes) || isElf(bytes)) {
      throw new SessionArtifactError('ARTIFACT_MIME_DENIED', 'SVG, executable, or .rdc content is rejected.');
    }
    const magicMime = detectImageMagicMime(bytes);
    const extensionMime = MIME_BY_EXTENSION[ext];
    const declared = declaredMime?.trim().toLowerCase();
    if (declared && !SESSION_ARTIFACT_ALLOWED_MIME_SET.has(declared)) {
      throw new SessionArtifactError('ARTIFACT_MIME_DENIED', declared);
    }
    if (declared === 'image/svg+xml') {
      throw new SessionArtifactError('ARTIFACT_MIME_DENIED', declared);
    }
    let mime = declared ?? magicMime ?? extensionMime;
    if (!mime && looksLikeUtf8Text(bytes)) {
      mime = 'text/plain';
    }
    if (!mime || !SESSION_ARTIFACT_ALLOWED_MIME_SET.has(mime)) {
      throw new SessionArtifactError('ARTIFACT_MIME_DENIED', mime ?? 'unknown');
    }
    if (magicMime && mime.startsWith('image/') && magicMime !== mime) {
      throw new SessionArtifactError('ARTIFACT_MIME_DENIED', `magic ${magicMime} does not match ${mime}.`);
    }
    return mime;
  }

  private artifactsRootFor(sessionId: string | null | undefined): string {
    if (!sessionId?.trim()) {
      throw new SessionArtifactError('ARTIFACT_SESSION_DENIED', 'an owning session is required.');
    }
    const sessionPath = this.resolveSessionPath(sessionId.trim());
    if (!sessionPath) {
      throw new SessionArtifactError('ARTIFACT_SESSION_DENIED', `session not found: ${sessionId}`);
    }
    const resolvedSession = path.resolve(sessionPath);
    if (!fs.existsSync(resolvedSession)) {
      throw new SessionArtifactError('ARTIFACT_SESSION_DENIED', `session path missing: ${sessionId}`);
    }
    assertNoSymlinkPath(resolvedSession);
    const realSession = fs.realpathSync.native(resolvedSession);
    return path.join(realSession, SESSION_ARTIFACT_ROOT_DIR);
  }

  private existingRegularFileBytes(absolutePath: string): number {
    if (!fs.existsSync(absolutePath)) return 0;
    const stat = fs.lstatSync(absolutePath);
    if (stat.isSymbolicLink()) {
      throw new SessionArtifactError('ARTIFACT_SYMLINK_REJECTED', absolutePath);
    }
    if (!stat.isFile()) return 0;
    assertNoHardlinkFile(absolutePath, stat);
    return stat.size;
  }

  private measureDiskUsage(artifactsRoot: string, toolOutputsRoot: string): { bytes: number; toolOutputFiles: number } {
    let bytes = 0;
    let toolOutputFiles = 0;
    for (const category of SESSION_ARTIFACT_CATEGORIES) {
      walkFiles(path.join(artifactsRoot, category), (filePath, stat) => {
        if (isSessionArtifactTempFile(filePath)) return;
        bytes += stat.size;
        if (isWithinRoot(filePath, toolOutputsRoot)) {
          toolOutputFiles += 1;
        }
      });
    }
    return { bytes, toolOutputFiles };
  }

  private sweepTempLeftovers(artifactsRoot: string): void {
    walkFiles(artifactsRoot, (filePath, stat) => {
      if (!filePath.toLowerCase().endsWith('.tmp')) return;
      if (stat.isSymbolicLink() || !stat.isFile()) return;
      fs.rmSync(filePath, { force: true });
    });
  }

  private writeTempSibling(absolutePath: string, bytes: Buffer): string {
    const tempPath = `${absolutePath}.${process.pid}.${generateShortId()}.tmp`;
    if (isSessionArtifactTempFile(absolutePath)) {
      throw new SessionArtifactError('ARTIFACT_WRITE_FAILED', 'a temp file name cannot be written as an artifact.');
    }
    fs.writeFileSync(tempPath, bytes);
    return tempPath;
  }

  private atomicRename(from: string, to: string): void {
    renameWithRetrySync(from, to);
  }
}

export const sessionArtifactResolver = new SessionArtifactResolver();
