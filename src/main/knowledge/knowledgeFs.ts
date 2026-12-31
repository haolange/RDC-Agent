import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { AppError } from '@shared/errors/appError';
import { samePath } from '../platform/paths';
import { writeFileAtomic } from '../runtime/atomicFile';
import type { KnowledgeCardDetail, KnowledgeCardSummary, KnowledgeSpace } from '@shared/types/knowledge';
import type { ParsedKnowledgeSource } from './knowledgeCardSchema';

const PREVIEW_MAX_CHARS = 160;
const MAX_WALK_DEPTH = 8;

export const toPosixRelative = (value: string): string => value.split(path.sep).join('/');

export const isPathInside = (rootPath: string, targetPath: string): boolean => {
  const relative = path.relative(path.resolve(rootPath), path.resolve(targetPath));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

/** Readable text inside a structured chapter: its string values in order, so a preview never shows JSON. */
export function structuredText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value.map(structuredText).filter(Boolean).join(' · ');
  if (value && typeof value === 'object') return Object.values(value).map(structuredText).filter(Boolean).join(' · ');
  return '';
}

export function extractPreview(body: string): string | undefined {
  const title = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
  // Structured chapters (scope, root cause) are rendered by the reader, not shown raw in a one-line preview,
  // and a chapter that only repeats the title adds nothing.
  const prose = body
    .replace(/```[\s\S]*?```/g, '')
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/^#+\s+.+$/gm, '').trim())
    .filter((paragraph) => paragraph && paragraph !== title && !/^[[{]/.test(paragraph))
    .join(' ');
  const plain = prose
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`>#-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return undefined;
  return plain.length > PREVIEW_MAX_CHARS ? `${plain.slice(0, PREVIEW_MAX_CHARS - 1)}…` : plain;
}

export async function resolveWithinRoot(rootPath: string, relativePath: string): Promise<string> {
  const normalizedRelative = toPosixRelative(relativePath).replace(/^\/+/, '');
  if (!normalizedRelative || normalizedRelative.includes('\0') || normalizedRelative.split('/').includes('..')) {
    throw new Error('Invalid knowledge card path.');
  }
  const lexical = path.resolve(rootPath, ...normalizedRelative.split('/'));
  if (!isPathInside(rootPath, lexical)) throw new Error('Knowledge card path escaped its space root.');
  try {
    const realRoot = await fs.realpath(rootPath);
    const realTarget = await fs.realpath(lexical);
    if (!isPathInside(realRoot, realTarget)) throw new Error('Knowledge card path escaped its space root.');
    return realTarget;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error('Knowledge card not found.', { cause: error });
    throw error;
  }
}

export async function walkMarkdownFiles(rootPath: string): Promise<{ realRoot: string; files: string[] }> {
  try {
    await fs.mkdir(rootPath, { recursive: true });
  } catch {
    return { realRoot: rootPath, files: [] };
  }
  let realRoot: string;
  try {
    realRoot = await fs.realpath(rootPath);
  } catch {
    return { realRoot: rootPath, files: [] };
  }
  const files: string[] = [];
  const walk = async (absoluteDir: string, depth: number): Promise<void> => {
    if (depth > MAX_WALK_DEPTH) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(absoluteDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const absolute = path.join(absoluteDir, entry.name);
      let realAbsolute: string;
      try {
        realAbsolute = await fs.realpath(absolute);
      } catch {
        continue;
      }
      if (!isPathInside(realRoot, realAbsolute)) continue;
      if (entry.isDirectory()) {
        await walk(absolute, depth + 1);
        continue;
      }
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) files.push(absolute);
    }
  };
  await walk(realRoot, 0);
  return { realRoot, files };
}

export function toCardSummary(
  space: KnowledgeSpace,
  relativePath: string,
  parsed: ParsedKnowledgeSource,
  updatedAt: number,
): KnowledgeCardSummary {
  const preview = parsed.record.preview ?? extractPreview(parsed.body);
  return {
    cardId: parsed.record.cardId || `${space.spaceId}:${relativePath}`,
    spaceId: space.spaceId,
    relativePath,
    title: parsed.record.title,
    ...(preview ? { preview } : {}),
    updatedAt,
    ...(parsed.record.type ? { type: parsed.record.type } : {}),
    ...(parsed.record.lifecycle ? { lifecycle: parsed.record.lifecycle } : {}),
  };
}

async function lstatOrNull(target: string): Promise<import('node:fs').Stats | null> {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function assertNotLink(stat: import('node:fs').Stats, target: string): void {
  if (stat.isSymbolicLink()) {
    throw new AppError('KNOWLEDGE_WRITE_PATH_REJECTED', `refusing symlink/junction write path ${target}.`);
  }
  if (stat.isFile() && stat.nlink > 1) {
    throw new AppError(
      'KNOWLEDGE_WRITE_PATH_REJECTED',
      `refusing hardlinked write path ${target} (nlink=${stat.nlink}).`,
    );
  }
}

function lexicalAncestorChain(absolute: string): string[] {
  const hops: string[] = [];
  let current = path.resolve(absolute);
  let parent = path.dirname(current);
  hops.unshift(current);
  while (parent !== current) {
    current = parent;
    hops.unshift(current);
    parent = path.dirname(current);
  }
  return hops;
}

async function assertLexicalAncestorsAreLinkFree(absolute: string): Promise<void> {
  for (const hop of lexicalAncestorChain(absolute)) {
    const stat = await lstatOrNull(hop);
    if (!stat) continue;
    assertNotLink(stat, hop);
    const real = await fs.realpath(hop);
    if (!samePath(real, hop)) {
      throw new AppError('KNOWLEDGE_WRITE_PATH_REJECTED', `path escapes through a link at ${hop}.`);
    }
  }
}

export async function assertSafeKnowledgeWriteTarget(rootPath: string, relativePath: string): Promise<string> {
  const normalizedRelative = toPosixRelative(relativePath).replace(/^\/+/, '');
  if (!normalizedRelative || normalizedRelative.includes('\0') || normalizedRelative.split('/').includes('..')) {
    throw new AppError('KNOWLEDGE_WRITE_PATH_REJECTED', 'relative path contains .., NUL, or is empty.');
  }
  const lexicalRoot = path.resolve(rootPath);
  await assertLexicalAncestorsAreLinkFree(lexicalRoot);
  await fs.mkdir(lexicalRoot, { recursive: true });
  const realRoot = await fs.realpath(lexicalRoot);
  if (!samePath(realRoot, lexicalRoot)) {
    throw new AppError(
      'KNOWLEDGE_WRITE_PATH_REJECTED',
      `space root realpath diverged from lexical path ${lexicalRoot}.`,
    );
  }
  const lexical = path.resolve(lexicalRoot, ...normalizedRelative.split('/'));
  if (!isPathInside(lexicalRoot, lexical)) {
    throw new AppError('KNOWLEDGE_WRITE_PATH_REJECTED', 'Knowledge card path escaped its space root.');
  }
  let current = lexicalRoot;
  for (const part of path.relative(lexicalRoot, lexical).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await lstatOrNull(current);
    if (!stat) continue;
    assertNotLink(stat, current);
  }
  return lexical;
}

export async function writeKnowledgeCardAtomic(absolutePath: string, contents: string): Promise<void> {
  await writeFileAtomic(absolutePath, contents);
  const written = await fs.readFile(absolutePath, 'utf8');
  const expected = createHash('sha256').update(contents, 'utf8').digest('hex');
  const actual = createHash('sha256').update(written, 'utf8').digest('hex');
  if (expected !== actual) {
    throw new AppError('KNOWLEDGE_WRITE_INTEGRITY', `post-write hash mismatch for ${absolutePath}.`);
  }
  const writtenStat = await fs.lstat(absolutePath);
  assertNotLink(writtenStat, absolutePath);
}

export function toCardDetail(
  space: KnowledgeSpace,
  relativePath: string,
  parsed: ParsedKnowledgeSource,
  updatedAt: number,
): KnowledgeCardDetail {
  return {
    ...toCardSummary(space, relativePath, parsed, updatedAt),
    content: parsed.body,
    body: parsed.record.body,
    scope: parsed.record.scope ?? {},
    relations: parsed.record.relations ?? [],
    ...(parsed.record.sourceStatus ? { sourceStatus: parsed.record.sourceStatus } : {}),
    ...(parsed.record.caseId ? { caseId: parsed.record.caseId } : {}),
    ...(parsed.record.chapters ? { chapters: parsed.record.chapters } : {}),
    ...(parsed.record.shaderFingerprints ? { shaderFingerprints: parsed.record.shaderFingerprints } : {}),
    ...(parsed.record.passNames ? { passNames: parsed.record.passNames } : {}),
    ...(parsed.record.images?.length ? { images: parsed.record.images } : {}),
    ...(parsed.record.missingAssets?.length ? { missingAssets: parsed.record.missingAssets } : {}),
    ...(parsed.record.sourceHash ? { sourceHash: parsed.record.sourceHash } : {}),
    ...(parsed.record.sourceMtimeMs != null ? { sourceMtimeMs: parsed.record.sourceMtimeMs } : {}),
    ...(parsed.record.sourceSize != null ? { sourceSize: parsed.record.sourceSize } : {}),
  };
}
