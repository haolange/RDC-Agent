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
  ARTIFACT_READ_MAX_OUTPUT_BYTES,
  ARTIFACT_READ_MAX_OUTPUT_LINES,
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
  readArtifactJsonView,
  searchedMultilineFields,
  type ArtifactJsonTextView,
  type ArtifactMultilineField,
} from './SessionArtifactJsonInspection';
import { selectArtifactSearch, type ArtifactSearchGroup, type ArtifactTextSearch } from './SessionArtifactTextSearch';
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

export interface SessionArtifactReadResult {
  textView?: ArtifactJsonTextView;
  search?: ArtifactTextSearch;
  /** Set instead of `search` when several literals were searched: the matches of each. */
  searchGroups?: ArtifactSearchGroup[];
  /** Multi-line strings of a JSON view that hold a searched literal, which the view shows as one escaped line. */
  multilineFields?: ArtifactMultilineField[];
  /** Opt-in native vision payload; absent from ordinary IPC reads. */
  imageData?: string;
  uri: string;
  category: SessionArtifactCategory;
  relativePath: string;
  mimeType: string;
  hash: string;
  bytes: number;
  text?: string;
  truncated: boolean;
  offset: number;
  limit: number;
  totalLines?: number;
  next?: { offset: number; column: number };
  owner?: string;
  source?: SessionArtifactSourceRef;
}

/** A whole artifact as `load` returns it. */
export interface SessionArtifactLoad {
  absolutePath: string;
  identity: string;
  bytes: Buffer;
  hash: string;
  mimeType: string;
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

  read(
    sessionId: string | null | undefined,
    uri: string,
    options?: {
      offset?: number;
      column?: number;
      limit?: number;
      maxBytes?: number;
      expectedHash?: string;
      includeImageData?: boolean;
      /** Show a JSON artifact as a reader sees it: chunks joined and embedded JSON decoded (readArtifactJsonView). */
      decodeJson?: boolean;
      /** With decodeJson: start the view at this RFC 6901 pointer. */
      textPointer?: string;
      /** One literal pages by cursor; several return their groups of matches without a cursor. */
      search?: string | readonly string[];
      /** Lines of context around each searched match. */
      contextLines?: number;
    },
  ): SessionArtifactReadResult {
    const resolved = this.resolve(sessionId, uri);
    if (!fs.existsSync(resolved.absolutePath)) {
      throw new SessionArtifactError('ARTIFACT_NOT_FOUND', resolved.uri);
    }
    this.assertReadableFile(resolved, fs.lstatSync(resolved.absolutePath));
    const bytes = fs.readFileSync(resolved.absolutePath);
    const { fileMimeType, hash, mimeType, byteLength, record } = this.admitBytes(
      resolved.relativePath,
      bytes,
      options?.expectedHash,
    );
    if (options?.textPointer !== undefined && fileMimeType !== 'application/json') {
      throw new SessionArtifactError(
        'ARTIFACT_MIME_DENIED',
        'textPointer selects inside a JSON artifact. Omit it for images or plain text.',
      );
    }
    if ((options?.search !== undefined || options?.textPointer !== undefined) && mimeType.startsWith('image/')) {
      throw new SessionArtifactError('ARTIFACT_MIME_DENIED', 'Text selection and search do not read image pixels.');
    }
    const view =
      (options?.decodeJson || options?.textPointer !== undefined) && fileMimeType === 'application/json'
        ? readArtifactJsonView(bytes, options.textPointer)
        : undefined;
    const offset = Math.max(1, Math.floor(options?.offset ?? 1));
    const limit = Math.max(
      1,
      Math.min(ARTIFACT_READ_MAX_OUTPUT_LINES, Math.floor(options?.limit ?? ARTIFACT_READ_MAX_OUTPUT_LINES)),
    );
    if (mimeType.startsWith('image/')) {
      return {
        ...(options?.includeImageData ? { imageData: bytes.toString('base64') } : {}),
        uri: resolved.uri,
        category: resolved.category,
        relativePath: resolved.relativePath,
        mimeType,
        hash,
        bytes: byteLength,
        truncated: false,
        offset: 1,
        limit,
        owner: record.owner,
        source: record.source,
      };
    }
    const text = view?.text ?? bytes.toString('utf8').replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    const column = Math.max(0, Math.floor(options?.column ?? 0));
    const firstLine = lines[offset - 1] ?? '';
    if (column > firstLine.length || (column > 0 && /[\uDC00-\uDFFF]/.test(firstLine[column] ?? ''))) {
      throw new SessionArtifactError('ARTIFACT_URI_INVALID', 'Invalid paging column; use the exact returned cursor.');
    }
    const maxBytes = Math.max(
      4,
      Math.min(ARTIFACT_READ_MAX_OUTPUT_BYTES, options?.maxBytes ?? ARTIFACT_READ_MAX_OUTPUT_BYTES),
    );
    if (options?.search !== undefined) {
      const found = selectArtifactSearch(text, options.search, options, {
        cursor: { offset, column },
        limit,
        maxBytes,
      });
      return {
        uri: resolved.uri,
        category: resolved.category,
        relativePath: resolved.relativePath,
        mimeType,
        hash,
        bytes: byteLength,
        ...found,
        ...(view ? { textView: view.view } : {}),
        ...searchedMultilineFields(view, options.search),
        truncated: found.next !== undefined,
        offset,
        limit,
        totalLines: lines.length,
        owner: record.owner,
        source: record.source,
      };
    }
    const window = lines.slice(offset - 1, offset - 1 + limit);
    if (window.length) window[0] = window[0].slice(column);
    const hasLaterLines = offset - 1 + window.length < lines.length;
    const selected = window.join('\n') + (hasLaterLines ? '\n' : '');
    const rendered = this.sliceUtf8(selected, maxBytes);
    const truncated = hasLaterLines || rendered.length < selected.length;
    const consumed = rendered.split('\n');
    const next = truncated
      ? {
          offset: offset + consumed.length - 1,
          column: consumed.length === 1 ? column + rendered.length : consumed[consumed.length - 1].length,
        }
      : undefined;
    return {
      uri: resolved.uri,
      category: resolved.category,
      relativePath: resolved.relativePath,
      mimeType,
      hash,
      bytes: byteLength,
      text: rendered,
      ...(view ? { textView: view.view } : {}),
      truncated,
      offset,
      limit,
      totalLines: lines.length,
      ...(next ? { next } : {}),
      owner: record.owner,
      source: record.source,
    };
  }

  /**
   * A whole artifact with the checks of `read`, its bytes fetched without blocking the event loop. `identity` is the
   * file's before the read, so a change made meanwhile shows as a different file next time.
   */
  async load(
    sessionId: string | null | undefined,
    uri: string,
    options?: { expectedHash?: string },
  ): Promise<SessionArtifactLoad> {
    const resolved = this.resolve(sessionId, uri);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(resolved.absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      throw new SessionArtifactError('ARTIFACT_NOT_FOUND', resolved.uri);
    }
    this.assertReadableFile(resolved, stat);
    const bytes = await fs.promises.readFile(resolved.absolutePath);
    const { hash, mimeType } = this.admitBytes(resolved.relativePath, bytes, options?.expectedHash);
    return { absolutePath: resolved.absolutePath, identity: statToken(stat), bytes, hash, mimeType };
  }

  private assertReadableFile(resolved: SessionArtifactResolved, stat: fs.Stats): void {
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
  }

  /** What the bytes are: their type, the hash they are cited by and, for a tool result, its envelope. */
  private admitBytes(relativePath: string, bytes: Buffer, expectedHash: string | undefined) {
    const fileMimeType = this.assertAllowedBytes(relativePath, bytes);
    const fileHash = sha256Hex(bytes);
    const record = extractEnvelopeMeta(bytes, fileMimeType);
    const hash = record.hash ?? fileHash;
    if (expectedHash) {
      const expected = normalizeSha256(expectedHash);
      if (expected !== hash && expected !== fileHash) throw artifactHashMismatch(hash);
    }
    return {
      fileMimeType,
      hash,
      mimeType: record.mimeType ?? fileMimeType,
      byteLength: record.bytes ?? bytes.length,
      record,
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
      const written = fs.readFileSync(resolved.absolutePath);
      releaseSessionArtifactReservation(reservation);
      reservation = null;
      return {
        uri: resolved.uri,
        category: resolved.category,
        relativePath: resolved.relativePath,
        mimeType,
        hash,
        bytes: written.length,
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

  private sliceUtf8(text: string, maxBytes: number): string {
    const buf = Buffer.from(text, 'utf8');
    if (buf.byteLength <= maxBytes) return text;
    let end = maxBytes;
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
    return buf.subarray(0, end).toString('utf8');
  }
}

export const sessionArtifactResolver = new SessionArtifactResolver();
