/** The persisted source index of one project and the facts it holds per file. */

import { z } from 'zod';
import { sha256Hex } from '../runtime/contentHash';

export const PROJECT_FILE_KINDS = ['shader', 'source', 'doc', 'skill', 'build'] as const;
export type ProjectFileKind = (typeof PROJECT_FILE_KINDS)[number];

/**
 * - `entry`: a function a pragma, attribute or `main` marks as a shader entry point.
 * - `function`: any other top-level shader function; the entry point may be named by host code instead.
 * - `resource`, `pass`, `shader-name`, `include`: shader declarations.
 * - `label`: a GPU debug label in source. `shader-ref`: a shader file name source code mentions.
 * - `title`, `heading`: documents and project skills. `build`: the build system a file belongs to.
 */
export const PROJECT_SYMBOL_TYPES = [
  'entry',
  'function',
  'resource',
  'pass',
  'shader-name',
  'include',
  'label',
  'shader-ref',
  'title',
  'heading',
  'build',
] as const;
export type ProjectSymbolType = (typeof PROJECT_SYMBOL_TYPES)[number];

/**
 * Identifies source text whatever its line endings: compilers embed a file with LF or one more newline at the end while
 * the checkout has CRLF or a byte order mark.
 */
export const sourceTextSha256 = (text: string): string =>
  sha256Hex(
    text
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n')
      .trimEnd(),
  );

const count = z.number().int().nonnegative();

const ProjectSymbolSchema = z
  .object({ type: z.enum(PROJECT_SYMBOL_TYPES), name: z.string().min(1), line: z.number().int().positive() })
  .strict();

const ProjectFileEntrySchema = z
  .object({
    /** Relative to the project root, with forward slashes. */
    path: z.string().min(1),
    kind: z.enum(PROJECT_FILE_KINDS),
    size: count,
    mtimeMs: z.number().int(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    /** `sourceTextSha256` of the file, comparable with source a compiler embedded. */
    textSha256: z.string().regex(/^[a-f0-9]{64}$/),
    symbols: z.array(ProjectSymbolSchema),
  })
  .strict();

const countByKind = z.partialRecord(z.enum(PROJECT_FILE_KINDS), count);

const ProjectIndexSkippedSchema = z
  .object({
    /** Ignored directory names that were present, with how many of each. */
    ignoredDirectories: z.record(z.string(), count),
    oversized: count,
    binary: count,
    unreadable: count,
    symlinks: count,
    protected: count,
    /** Recognized files past the file limit, by kind. */
    overFileLimit: countByKind,
    /** Recognized files or links left unread (oversized, unreadable, symlink), by kind. */
    unread: countByKind,
    /** Unreadable directories, and links that may be directories: what they hold is unknown. */
    unlisted: count,
    /** Files whose facts reached the per-file limit, by kind. */
    cappedFacts: countByKind,
    /** The walk stopped before it had listed the whole tree. */
    walkLimitReached: z.boolean(),
  })
  .strict();

export const ProjectIndexSchema = z
  .object({
    root: z.string().min(1),
    indexedAt: count,
    files: z.array(ProjectFileEntrySchema),
    skipped: ProjectIndexSkippedSchema,
  })
  .strict();

export type ProjectSymbol = z.infer<typeof ProjectSymbolSchema>;
export type ProjectFileEntry = z.infer<typeof ProjectFileEntrySchema>;
export type ProjectIndexSkipped = z.infer<typeof ProjectIndexSkippedSchema>;
export type ProjectIndex = z.infer<typeof ProjectIndexSchema>;

export interface ProjectIndexLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxWalkEntries: number;
  maxSymbolsPerFile: number;
}

export const PROJECT_INDEX_LIMITS: ProjectIndexLimits = {
  maxFiles: 60_000,
  maxFileBytes: 1024 * 1024,
  maxWalkEntries: 600_000,
  maxSymbolsPerFile: 300,
};

/**
 * What belongs in the index and was left out, in words; empty for a complete index. Ignored and protected directories
 * are not part of the project.
 */
export function missingFromIndex(skipped: ProjectIndexSkipped): string[] {
  const byKind = (counts: ProjectIndexSkipped['unread'], what: string) =>
    Object.entries(counts).map(([kind, value]) => `${value} ${kind} file(s) ${what}`);
  return [
    ...byKind(skipped.overFileLimit, 'over the file limit'),
    ...byKind(skipped.unread, 'not read (oversized, unreadable or symlink)'),
    ...(skipped.unlisted ? [`${skipped.unlisted} unreadable or linked directory(ies) not listed`] : []),
    ...byKind(skipped.cappedFacts, 'with more facts than kept'),
    ...(skipped.walkLimitReached ? ['the walk stopped before the whole tree was listed'] : []),
  ];
}
