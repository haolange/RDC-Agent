/** Lists the indexable files of a project tree without following links, so nothing outside the root is read. */

import fs from 'node:fs/promises';
import path from 'node:path';
import { WORKSPACE_IGNORED_DIRS } from '../runtime/workspaceIgnore';
import { classifyProjectFile } from './classifyProjectFile';
import type { ProjectFileKind, ProjectIndexLimits, ProjectIndexSkipped } from './projectIndexSchema';

/** Generated or cached trees of game engines and IDEs; indexing their copies would make every source match ambiguous. */
const PROJECT_IGNORED_DIRS: ReadonlySet<string> = new Set([
  'Binaries',
  'Intermediate',
  'Saved',
  'DerivedDataCache',
  'obj',
  '.vs',
  '.idea',
  '__pycache__',
]);
const STAT_BATCH = 64;

export interface ProjectFileCandidate {
  path: string;
  kind: ProjectFileKind;
  size: number;
  mtimeMs: number;
}

export interface ProjectWalk {
  candidates: ProjectFileCandidate[];
  skipped: ProjectIndexSkipped;
}

interface WalkInput {
  root: string;
  limits: ProjectIndexLimits;
  readProtected: (absolutePath: string) => boolean;
  signal?: AbortSignal;
}

type Listed = { path: string; kind: ProjectFileKind };

interface Directory {
  relative: string;
  /** Child names to descend into, when the directory is only partly part of the project. */
  only?: ReadonlySet<string>;
}

/**
 * The directories and files of one directory that belong to the project. In `.gpu-agent` only project skills do. In a
 * Unity project's `Library` only the package cache does, which holds the sources of the render pipeline shaders.
 */
function admit(directory: Directory, entry: import('node:fs').Dirent, siblings: ReadonlySet<string>): Directory | null {
  const relative = directory.relative ? `${directory.relative}/${entry.name}` : entry.name;
  if (directory.only && !directory.only.has(entry.name)) return null;
  if (WORKSPACE_IGNORED_DIRS.has(entry.name) || PROJECT_IGNORED_DIRS.has(entry.name)) return null;
  if (entry.name === '.gpu-agent') return { relative, only: new Set(['skills']) };
  if (entry.name === 'Library' && siblings.has('Assets')) return { relative, only: new Set(['PackageCache']) };
  return { relative };
}

/** The files of one directory level, with its subdirectories appended to `pending`. */
async function listDirectory(
  input: WalkInput,
  directory: Directory,
  pending: Directory[],
  walk: ProjectWalk,
): Promise<Listed[]> {
  const absolute = path.join(input.root, directory.relative);
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(absolute, { withFileTypes: true });
  } catch (error) {
    if (!directory.relative) throw error;
    walk.skipped.unreadable += 1;
    return [];
  }
  // A CMake build tree holds configured copies of sources.
  if (directory.relative && entries.some((entry) => entry.name === 'CMakeCache.txt')) {
    countIgnored(walk.skipped, 'CMake build tree');
    return [];
  }
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const siblings = new Set(entries.map((entry) => entry.name));
  const files: Listed[] = [];
  for (const entry of entries) {
    if (input.readProtected(path.join(absolute, entry.name))) walk.skipped.protected += 1;
    else if (entry.isSymbolicLink()) walk.skipped.symlinks += 1;
    else if (entry.isDirectory()) {
      const child = admit(directory, entry, siblings);
      if (child) pending.push(child);
      else countIgnored(walk.skipped, entry.name);
    } else if (entry.isFile() && !directory.only) {
      const relative = directory.relative ? `${directory.relative}/${entry.name}` : entry.name;
      const kind = classifyProjectFile(relative);
      if (kind) files.push({ path: relative, kind });
    }
  }
  return files;
}

function countIgnored(skipped: ProjectIndexSkipped, name: string): void {
  skipped.ignoredDirectories[name] = (skipped.ignoredDirectories[name] ?? 0) + 1;
}

/** When the file limit is reached, GPU-relevant kinds are kept first. */
const KIND_PRIORITY: Readonly<Record<ProjectFileKind, number>> = { shader: 0, build: 1, skill: 2, doc: 3, source: 4 };

function applyFileLimit(files: Listed[], limit: number, skipped: ProjectIndexSkipped): Listed[] {
  files.sort(
    (left, right) => KIND_PRIORITY[left.kind] - KIND_PRIORITY[right.kind] || left.path.localeCompare(right.path),
  );
  for (const file of files.slice(limit)) {
    skipped.overFileLimit[file.kind] = (skipped.overFileLimit[file.kind] ?? 0) + 1;
  }
  return files.slice(0, limit);
}

export async function walkProject(input: WalkInput): Promise<ProjectWalk> {
  const walk: ProjectWalk = {
    candidates: [],
    skipped: {
      ignoredDirectories: {},
      oversized: 0,
      binary: 0,
      unreadable: 0,
      symlinks: 0,
      protected: 0,
      overFileLimit: {},
      cappedFacts: 0,
      walkLimitReached: false,
    },
  };
  const pending: Directory[] = [{ relative: '' }];
  const listed: Listed[] = [];
  let visited = 0;
  // Breadth first, so a walk that reaches its limit still covered the upper levels of every part of the tree.
  for (let next = 0; next < pending.length; next += 1) {
    input.signal?.throwIfAborted();
    if (visited >= input.limits.maxWalkEntries) {
      walk.skipped.walkLimitReached = true;
      break;
    }
    const files = await listDirectory(input, pending[next]!, pending, walk);
    visited += files.length + 1;
    for (const file of files) listed.push(file);
  }
  const admitted = applyFileLimit(listed, input.limits.maxFiles, walk.skipped);
  for (let start = 0; start < admitted.length; start += STAT_BATCH) {
    input.signal?.throwIfAborted();
    const batch = admitted.slice(start, start + STAT_BATCH);
    const stats = await Promise.all(batch.map((file) => fs.lstat(path.join(input.root, file.path)).catch(() => null)));
    batch.forEach((file, index) => {
      const stat = stats[index];
      if (!stat?.isFile()) walk.skipped.unreadable += 1;
      else if (stat.size > input.limits.maxFileBytes) walk.skipped.oversized += 1;
      else walk.candidates.push({ ...file, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) });
    });
  }
  return walk;
}
