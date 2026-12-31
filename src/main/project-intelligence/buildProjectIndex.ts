/**
 * One incremental build: an unchanged (size, mtime) keeps its entry, a changed file is hashed again and keeps its facts
 * when the content is the same, and a file that is gone is dropped. Runs in the index worker, or in place from source.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readProtectionFor } from '../runtime/protectedRoots';
import { writeFileAtomic } from '../runtime/atomicFile';
import { extractProjectFacts } from './extractProjectFacts';
import {
  ProjectIndexSchema,
  sourceTextSha256,
  type ProjectFileEntry,
  type ProjectIndex,
  type ProjectIndexLimits,
} from './projectIndexSchema';
import { skipFile, walkProject, type ProjectFileCandidate, type ProjectWalk } from './walkProject';

const READ_BATCH = 16;

export interface ProjectIndexBuildRequest {
  /** The realpath of the project root. */
  root: string;
  indexPath: string;
  protectedRoots: readonly string[];
  limits: ProjectIndexLimits;
}

export interface ProjectIndexChanges {
  added: number;
  /** Same size and mtime: not read. */
  unchanged: number;
  /** Read again; the content hash, and so the facts, stayed the same. */
  rehashed: number;
  updated: number;
  removed: number;
}

export interface ProjectIndexBuildResult {
  index: ProjectIndex;
  changes: ProjectIndexChanges;
  /** Why the stored index could not be used and everything was read again. */
  rebuiltBecause?: string;
}

async function readStoredIndex(
  request: ProjectIndexBuildRequest,
): Promise<{ stored: ProjectIndex | null; rebuiltBecause?: string }> {
  let text: string;
  try {
    text = await fs.readFile(request.indexPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { stored: null };
    return { stored: null, rebuiltBecause: (error as Error).message };
  }
  try {
    const stored = ProjectIndexSchema.parse(JSON.parse(text));
    if (stored.root !== request.root) return { stored: null, rebuiltBecause: 'the index names another project root' };
    return { stored };
  } catch (error) {
    return { stored: null, rebuiltBecause: (error as Error).message.slice(0, 400) };
  }
}

interface Build {
  request: ProjectIndexBuildRequest;
  walk: ProjectWalk;
  previous: ReadonlyMap<string, ProjectFileEntry>;
  files: ProjectFileEntry[];
  changes: ProjectIndexChanges;
}

/** The text of a source file; null for a binary asset that only shares the extension, which holds no candidate. */
function sourceText(bytes: Buffer): string | null {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  return bytes.includes(0) ? null : bytes.toString('utf8');
}

async function indexFile(build: Build, candidate: ProjectFileCandidate): Promise<void> {
  const previous = build.previous.get(candidate.path);
  if (previous && previous.size === candidate.size && previous.mtimeMs === candidate.mtimeMs) {
    build.changes.unchanged += 1;
    build.files.push(previous);
    return;
  }
  const bytes = await fs.readFile(path.join(build.request.root, candidate.path)).catch(() => null);
  if (!bytes) {
    skipFile(build.walk.skipped, 'unreadable', candidate.kind);
    return;
  }
  // The file may have grown since it was listed.
  if (bytes.length > build.request.limits.maxFileBytes) {
    skipFile(build.walk.skipped, 'oversized', candidate.kind);
    return;
  }
  const text = sourceText(bytes);
  if (text === null) {
    build.walk.skipped.binary += 1;
    return;
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const entry = { ...candidate, size: bytes.length, sha256, textSha256: sourceTextSha256(text) };
  if (previous?.sha256 === sha256 && previous.kind === candidate.kind) {
    build.changes.rehashed += 1;
    build.files.push({ ...entry, symbols: previous.symbols });
    return;
  }
  const facts = extractProjectFacts(candidate.kind, candidate.path, text, build.request.limits.maxSymbolsPerFile);
  build.changes[previous ? 'updated' : 'added'] += 1;
  build.files.push({ ...entry, symbols: facts.symbols });
}

export async function buildProjectIndex(
  request: ProjectIndexBuildRequest,
  signal?: AbortSignal,
): Promise<ProjectIndexBuildResult> {
  const { stored, rebuiltBecause } = await readStoredIndex(request);
  const walk = await walkProject({
    root: request.root,
    limits: request.limits,
    readProtected: readProtectionFor(request.protectedRoots),
    signal,
  });
  const build: Build = {
    request,
    walk,
    previous: new Map(stored?.files.map((file) => [file.path, file])),
    files: [],
    changes: { added: 0, unchanged: 0, rehashed: 0, updated: 0, removed: 0 },
  };
  for (let start = 0; start < walk.candidates.length; start += READ_BATCH) {
    signal?.throwIfAborted();
    await Promise.all(walk.candidates.slice(start, start + READ_BATCH).map((file) => indexFile(build, file)));
  }
  build.files.sort((left, right) => (left.path < right.path ? -1 : 1));
  for (const file of build.files)
    if (file.symbols.length >= request.limits.maxSymbolsPerFile)
      walk.skipped.cappedFacts[file.kind] = (walk.skipped.cappedFacts[file.kind] ?? 0) + 1;
  const kept = new Set(build.files.map((file) => file.path));
  build.changes.removed = [...build.previous.keys()].filter((key) => !kept.has(key)).length;
  const index: ProjectIndex = { root: request.root, indexedAt: Date.now(), files: build.files, skipped: walk.skipped };
  const { added, updated, rehashed, removed } = build.changes;
  const untouched = stored && added + updated + rehashed + removed === 0;
  if (!untouched || JSON.stringify(stored.skipped) !== JSON.stringify(walk.skipped)) {
    signal?.throwIfAborted();
    await fs.mkdir(path.dirname(request.indexPath), { recursive: true });
    await writeFileAtomic(request.indexPath, JSON.stringify(index));
  }
  return { index, changes: build.changes, ...(rebuiltBecause ? { rebuiltBecause } : {}) };
}
