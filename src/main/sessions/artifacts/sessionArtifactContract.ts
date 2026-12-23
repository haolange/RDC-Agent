import { SESSION_ARTIFACT_SCHEME } from '@shared/types/sessionArtifact';
import { AppError } from '@shared/errors/appError';

/**
 * session:// Artifact 契约与配额：grammar、category 闭集与配额数字的单一事实源。
 * investigation category 由 InvestigationArtifactService 写入 rdc.investigation 垂直记录；
 * surfaces category 存放聊天终答引用的 surface spec，按内容寻址，由 present_ui 写入。
 */

export const SESSION_ARTIFACT_CATEGORIES = ['plans', 'investigation', 'tool-outputs', 'surfaces'] as const;

export type SessionArtifactCategory = (typeof SESSION_ARTIFACT_CATEGORIES)[number];

export const SESSION_ARTIFACT_ALLOWED_MIME_TYPES = [
  'text/plain',
  'text/markdown',
  'application/json',
  'text/csv',
  'text/yaml',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const;

export interface SessionArtifactSourceRef {
  toolName: string;
  toolCallId: string;
}

export const SESSION_ARTIFACT_ERROR_CODES = [
  'ARTIFACT_URI_INVALID',
  'ARTIFACT_CATEGORY_UNKNOWN',
  'ARTIFACT_SESSION_DENIED',
  'ARTIFACT_PATH_ESCAPE',
  'ARTIFACT_SYMLINK_REJECTED',
  'ARTIFACT_HARDLINK_REJECTED',
  'ARTIFACT_NOT_FOUND',
  'ARTIFACT_MIME_DENIED',
  'ARTIFACT_TOO_LARGE',
  'ARTIFACT_QUOTA_EXCEEDED',
  'ARTIFACT_HASH_MISMATCH',
  'ARTIFACT_HASH_REQUIRED',
  'ARTIFACT_JSON_INVALID',
  'ARTIFACT_JSON_POINTER_INVALID',
  'ARTIFACT_JSON_INSPECTION_LIMIT',
  'ARTIFACT_WRITE_FAILED',
  'ARTIFACT_REQUEST_UNAVAILABLE',
  'ARTIFACT_REQUEST_CONFLICT',
  'ARTIFACT_IMAGE_RECEIPT_MISSING',
] as const;

export type SessionArtifactErrorCode = (typeof SESSION_ARTIFACT_ERROR_CODES)[number];

export class SessionArtifactError extends AppError {
  declare readonly code: SessionArtifactErrorCode;

  constructor(code: SessionArtifactErrorCode, message?: string) {
    super(code, message);
    this.name = 'SessionArtifactError';
  }
}

export const artifactHashMismatch = (currentHash: string): SessionArtifactError =>
  new SessionArtifactError(
    'ARTIFACT_HASH_MISMATCH',
    `sha256 does not match expectedHash; the current sha256 is ${currentHash}. Read again with it, or without expectedHash.`,
  );

export interface ParsedSessionArtifactUri {
  category: SessionArtifactCategory;
  relativePath: string;
}

const CATEGORY_SET = new Set<string>(SESSION_ARTIFACT_CATEGORIES);

export function isSessionArtifactCategory(value: string): value is SessionArtifactCategory {
  return CATEGORY_SET.has(value);
}

/**
 * 解析 `session://<category>/<relative-path>`。
 * 拒绝对路径、`..`、空段、反斜杠逃逸与未知 category。
 */
export function parseSessionArtifactUri(uri: string): ParsedSessionArtifactUri {
  if (typeof uri !== 'string' || uri.trim().length === 0) {
    throw new SessionArtifactError('ARTIFACT_URI_INVALID', 'URI is empty.');
  }
  const trimmed = uri.trim();
  if (!trimmed.startsWith(SESSION_ARTIFACT_SCHEME)) {
    throw new SessionArtifactError('ARTIFACT_URI_INVALID', `expected ${SESSION_ARTIFACT_SCHEME}<category>/<path>`);
  }
  const remainder = trimmed.slice(SESSION_ARTIFACT_SCHEME.length);
  if (!remainder || remainder.includes('\\') || remainder.includes('\0')) {
    throw new SessionArtifactError('ARTIFACT_URI_INVALID', 'backslash, NUL, or empty path is not allowed.');
  }
  const slash = remainder.indexOf('/');
  if (slash <= 0 || slash === remainder.length - 1) {
    throw new SessionArtifactError('ARTIFACT_URI_INVALID', 'category and relative path are required.');
  }
  const category = remainder.slice(0, slash);
  if (!isSessionArtifactCategory(category)) {
    throw new SessionArtifactError('ARTIFACT_CATEGORY_UNKNOWN', category);
  }
  const rawRelative = remainder.slice(slash + 1);
  if (/^[a-zA-Z]:/.test(rawRelative) || rawRelative.startsWith('/') || rawRelative.startsWith('\\')) {
    throw new SessionArtifactError('ARTIFACT_PATH_ESCAPE', 'absolute paths are not allowed.');
  }
  const segments = rawRelative.split('/');
  if (segments.length === 0 || segments.some((segment) => segment.length === 0)) {
    throw new SessionArtifactError('ARTIFACT_URI_INVALID', 'relative path is empty.');
  }
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || segment === '%2e' || segment === '%2E' || segment === '%2e%2e') {
      throw new SessionArtifactError('ARTIFACT_PATH_ESCAPE', 'path traversal is not allowed.');
    }
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new SessionArtifactError('ARTIFACT_URI_INVALID', 'malformed percent-encoding.');
    }
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('\\') ||
      decoded.includes('\0') ||
      decoded.includes('/') ||
      /^[a-zA-Z]:/.test(decoded)
    ) {
      throw new SessionArtifactError('ARTIFACT_PATH_ESCAPE', 'path traversal is not allowed.');
    }
  }
  return { category, relativePath: segments.join('/') };
}

export const SESSION_ARTIFACT_ROOT_DIR = 'session-artifacts';

/** 单文件上限。 */
export const SESSION_ARTIFACT_MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Original raster evidence; decoded bytes remain under the session quota. */
export const SESSION_ARTIFACT_MAX_IMAGE_BYTES = 32 * 1024 * 1024;

/** artifact_read 返回窗：字节。 */
export const ARTIFACT_READ_MAX_OUTPUT_BYTES = 200 * 1024;

/** Model-facing pages stay bounded and must never be recursively artifactized. */
export const ARTIFACT_TOOL_PAGE_BYTES = 16 * 1024;

/** artifact_read 返回窗：行。 */
export const ARTIFACT_READ_MAX_OUTPUT_LINES = 2000;

/** 工具结果序列化后自动卸货阈值。 */
export const TOOL_RESULT_ARTIFACTIZE_THRESHOLD_BYTES = 32 * 1024;

/** 单个 session 下 session-artifacts 合计上限。 */
export const SESSION_ARTIFACT_MAX_SESSION_BYTES = 512 * 1024 * 1024;

/** tool-outputs 最多文件数。 */
export const SESSION_ARTIFACT_MAX_TOOL_OUTPUT_FILES = 2048;

export const SESSION_ARTIFACT_ALLOWED_MIME_SET = new Set<string>(SESSION_ARTIFACT_ALLOWED_MIME_TYPES);

/** Canonical JSON envelope written for auto-artifactized tool outputs. */
export interface SessionArtifactizedEnvelope {
  owner: string;
  /** owner is the product conversation session, not a native replay session. */
  ownerScope?: 'product-session';
  source: SessionArtifactSourceRef;
  hash: string;
  size: number;
  mime: string;
  content: unknown;
  details: unknown;
  /** Pixels kept beside the result but never shown to the model, such as a region read's source image. */
  evidenceImages?: StoredToolImageRef[];
}

/** A stored tool image as the receipt names it: the exact artifact, its hash, MIME type and byte length. */
export interface StoredToolImageRef {
  type: 'image';
  ref: string;
  hash: string;
  mimeType: string;
  bytes: number;
}

export function isSessionArtifactSourceRef(value: unknown): value is SessionArtifactSourceRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.toolName === 'string' &&
    record.toolName.length > 0 &&
    typeof record.toolCallId === 'string' &&
    record.toolCallId.length > 0
  );
}

export function isSessionArtifactizedEnvelope(value: unknown): value is SessionArtifactizedEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.owner === 'string' &&
    record.owner.length > 0 &&
    isSessionArtifactSourceRef(record.source) &&
    typeof record.hash === 'string' &&
    /^[a-f0-9]{64}$/i.test(record.hash) &&
    typeof record.size === 'number' &&
    Number.isFinite(record.size) &&
    record.size >= 0 &&
    typeof record.mime === 'string' &&
    record.mime.length > 0 &&
    'content' in record &&
    'details' in record
  );
}

export function formatSessionArtifactUri(category: SessionArtifactCategory, relativePath: string): string {
  return `${SESSION_ARTIFACT_SCHEME}${category}/${relativePath.replace(/\\/g, '/')}`;
}

export function shortArtifactHash(hash: string): string {
  const normalized = hash.trim().toLowerCase();
  return normalized.length <= 8 ? normalized : normalized.slice(0, 8);
}

export function extractSessionArtifactUris(value: string): string[] {
  const matches = value.match(/session:\/\/[a-z0-9-]+\/[^\s"'<>]+/gi) ?? [];
  const uris: string[] = [];
  for (const match of matches) {
    // An elided URI ("session://investigation/records/...json") is a placeholder in prose or a tool's documentation,
    // never a stored artifact.
    if (match.includes('...')) continue;
    try {
      parseSessionArtifactUri(match.replace(/[.,;:]+$/, ''));
      uris.push(match.replace(/[.,;:]+$/, ''));
    } catch {
      // ignore non-canonical matches
    }
  }
  return uris;
}
