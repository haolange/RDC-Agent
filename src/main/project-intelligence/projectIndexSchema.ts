/** The persisted source index of one project and the facts it holds per file. */

import { z } from 'zod';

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
    symbols: z.array(ProjectSymbolSchema),
  })
  .strict();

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
    overFileLimit: z.partialRecord(z.enum(PROJECT_FILE_KINDS), count),
    /** Files whose facts reached the per-file limit. */
    cappedFacts: count,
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

/** Whether files or facts that belong in the index were left out; ignored directories are not part of the project. */
export function isIndexPartial(skipped: ProjectIndexSkipped): boolean {
  return (
    skipped.walkLimitReached ||
    skipped.oversized > 0 ||
    skipped.unreadable > 0 ||
    skipped.cappedFacts > 0 ||
    Object.values(skipped.overFileLimit).some((value) => value > 0)
  );
}
