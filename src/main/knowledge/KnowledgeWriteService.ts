import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { AppError } from '@shared/errors/appError';
import { writeFileAtomic } from '../runtime/atomicFile';
import { missingCaseChapters, parseKnowledgeFrontmatter, serializeKnowledgeCard } from './knowledgeCardSchema';
import { assertKnowledgeImagesAvailable } from './knowledgeAssetAvailability';
import { knowledgeHumanConfirmationRequired, knowledgeAssetsMissing } from './knowledgeErrors';
import { assertSafeKnowledgeWriteTarget, isPathInside, writeKnowledgeCardAtomic } from './knowledgeFs';
import { isKnowledgeImageFileName, isKnowledgeImagePathAllowed, normalizeKnowledgeImagePath } from './knowledgeImages';
import { knowledgeIndexService, KnowledgeIndexService } from './KnowledgeIndexService';
import { knowledgeQueryService } from './KnowledgeQueryService';
import type { KnowledgeStagedImage } from './knowledgeIngest';
import type { AgentPermissionMode } from '@shared/types/settings';
import type {
  KnowledgeCardRecord,
  KnowledgeHumanConfirmation,
  KnowledgeLifecycle,
  KnowledgeSpace,
} from '@shared/types/knowledge';

export interface KnowledgeWriteInput {
  spaceId: string;
  card: KnowledgeCardRecord;
  permissionMode: AgentPermissionMode;
  confirmation: KnowledgeHumanConfirmation;
  stagedImages?: KnowledgeStagedImage[];
  skipIndexRebuild?: boolean;
}

export interface KnowledgePromoteInput {
  spaceId: string;
  card: KnowledgeCardRecord;
  to: Extract<KnowledgeLifecycle, 'verified' | 'promoted' | 'retired'>;
  permissionMode: AgentPermissionMode;
  confirmation: KnowledgeHumanConfirmation;
}

export interface KnowledgeWriteDependencies {
  listSpaces(): KnowledgeSpace[];
  writeFile?(filePath: string, contents: string): Promise<void>;
  mkdir?(dirPath: string): Promise<void>;
  index?: KnowledgeIndexService;
  now(): Date;
}

function assertHumanConfirmation(
  confirmation: KnowledgeHumanConfirmation | undefined,
  permissionMode: AgentPermissionMode,
): void {
  if (confirmation?.explicitHumanConfirmation !== true) {
    throw knowledgeHumanConfirmationRequired(permissionMode);
  }
}

function resolveSpace(spaces: KnowledgeSpace[], spaceId: string): KnowledgeSpace {
  const space = spaces.find((entry) => entry.spaceId === spaceId);
  if (!space) throw new Error(`Unknown knowledge space: ${spaceId}`);
  return space;
}

function assertFixedIsNotVerified(card: KnowledgeCardRecord, to?: KnowledgeLifecycle): void {
  const becomingVerified = card.lifecycle === 'verified' || to === 'verified';
  if (becomingVerified && card.sourceStatus === 'fixed') {
    throw new AppError('KNOWLEDGE_LIFECYCLE_INVALID', 'sourceStatus=fixed is not verified.');
  }
}

async function readPreviousImagePaths(absolutePath: string, spaceId: string, relativePath: string): Promise<string[]> {
  try {
    const source = await fs.readFile(absolutePath, 'utf8');
    return (parseKnowledgeFrontmatter(source, { spaceId, relativePath }).record.images ?? []).map(
      (image) => image.relativePath,
    );
  } catch {
    return [];
  }
}

async function pruneEmptyAncestors(startDir: string, stopRoot: string): Promise<void> {
  const resolvedRoot = path.resolve(stopRoot);
  let current = path.resolve(startDir);
  while (current !== resolvedRoot && isPathInside(resolvedRoot, current)) {
    try {
      const entries = await fs.readdir(current);
      if (entries.length > 0) break;
      await fs.rmdir(current);
      current = path.dirname(current);
    } catch {
      break;
    }
  }
}

async function rollbackWrittenImages(rootPath: string, rollback: ReadonlyMap<string, Buffer | null>): Promise<void> {
  for (const [dest, previous] of [...rollback].reverse()) {
    if (previous === null) {
      await fs.rm(dest, { force: true });
      await pruneEmptyAncestors(path.dirname(dest), rootPath);
    } else {
      await writeFileAtomic(dest, previous);
    }
  }
}

async function cleanupOrphanedImages(
  rootPath: string,
  record: KnowledgeCardRecord,
  previousImages: readonly string[],
): Promise<void> {
  const keepTargets = new Set<string>();
  for (const image of record.images ?? []) {
    const normalized = normalizeKnowledgeImagePath(image.relativePath);
    if (!isKnowledgeImagePathAllowed(record.relativePath, normalized, record.caseId)) continue;
    keepTargets.add(path.resolve(rootPath, ...normalized.split('/')));
  }
  for (const relativePath of previousImages) {
    const normalized = normalizeKnowledgeImagePath(relativePath);
    if (!isKnowledgeImagePathAllowed(record.relativePath, normalized, record.caseId)) continue;
    const candidate = await assertSafeKnowledgeWriteTarget(rootPath, normalized).catch(() => null);
    if (candidate && !keepTargets.has(candidate)) await fs.rm(candidate, { force: true });
  }
  if (!record.caseId) return;
  const caseDir = await assertSafeKnowledgeWriteTarget(rootPath, `cases/${record.caseId}`).catch(() => null);
  if (!caseDir) return;
  const entries = await fs.readdir(caseDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !isKnowledgeImageFileName(entry.name)) continue;
    const candidate = path.resolve(caseDir, entry.name);
    if (!keepTargets.has(candidate)) await fs.rm(candidate, { force: true });
  }
  await pruneEmptyAncestors(caseDir, rootPath);
}

export class KnowledgeWriteService {
  constructor(private readonly overrides: KnowledgeWriteDependencies) {}

  async write(input: KnowledgeWriteInput): Promise<KnowledgeCardRecord> {
    assertHumanConfirmation(input.confirmation, input.permissionMode);
    if (input.card.lifecycle === 'candidate') {
      throw new AppError('KNOWLEDGE_LIFECYCLE_INVALID', 'persist Candidate via KnowledgeCandidateService, not Write.');
    }
    assertFixedIsNotVerified(input.card);
    if (
      (input.card.lifecycle === 'verified' || input.card.lifecycle === 'promoted') &&
      input.card.missingAssets?.length
    ) {
      throw knowledgeAssetsMissing();
    }
    if (input.card.lifecycle === 'verified' && input.card.type === 'case') {
      const missing = missingCaseChapters(input.card.chapters);
      if (missing.length > 0) {
        throw new AppError(
          'KNOWLEDGE_LIFECYCLE_INVALID',
          `case cannot be verified; missing chapters: ${missing.join(',')}`,
        );
      }
    }
    const spaces = this.overrides.listSpaces();
    const space = resolveSpace(spaces, input.spaceId);
    const record: KnowledgeCardRecord = {
      ...input.card,
      spaceId: space.spaceId,
      updatedAt: this.overrides.now().getTime(),
    };
    if ((record.lifecycle === 'verified' || record.lifecycle === 'promoted') && record.images?.length) {
      await assertKnowledgeImagesAvailable(
        record,
        spaces,
        input.stagedImages?.map((image) => image.relativePath),
      );
    }
    const absolute = await assertSafeKnowledgeWriteTarget(space.rootPath, record.relativePath);
    const previousImages = await readPreviousImagePaths(absolute, space.spaceId, record.relativePath);
    const serialized = serializeKnowledgeCard(record);
    const rolledImages = await this.writeImagesFirst(space.rootPath, record, input.stagedImages);
    try {
      const parent = path.dirname(absolute);
      if (this.overrides.mkdir) await this.overrides.mkdir(parent);
      else await fs.mkdir(parent, { recursive: true });
      if (this.overrides.writeFile) {
        await this.overrides.writeFile(absolute, serialized);
        const written = await fs.readFile(absolute, 'utf8');
        const expected = createHash('sha256').update(serialized, 'utf8').digest('hex');
        const actual = createHash('sha256').update(written, 'utf8').digest('hex');
        if (expected !== actual) {
          throw new AppError('KNOWLEDGE_WRITE_INTEGRITY', `post-write hash mismatch for ${absolute}.`);
        }
      } else {
        await writeKnowledgeCardAtomic(absolute, serialized);
      }
    } catch (error) {
      await rollbackWrittenImages(space.rootPath, rolledImages);
      throw error;
    }
    await cleanupOrphanedImages(space.rootPath, record, previousImages);
    if (!input.skipIndexRebuild) await this.rebuildIndex();
    return record;
  }

  async rebuildIndex(): Promise<void> {
    await this.overrides.index?.rebuild();
  }

  private async writeImagesFirst(
    rootPath: string,
    record: KnowledgeCardRecord,
    incoming?: KnowledgeStagedImage[],
  ): Promise<Map<string, Buffer | null>> {
    const rollback = new Map<string, Buffer | null>();
    const declared = new Set((record.images ?? []).map((image) => normalizeKnowledgeImagePath(image.relativePath)));
    const targets = (incoming ?? []).filter((image) => {
      const normalized = normalizeKnowledgeImagePath(image.relativePath);
      return declared.has(normalized) && isKnowledgeImagePathAllowed(record.relativePath, normalized, record.caseId);
    });
    if (targets.length === 0) return rollback;
    try {
      for (const image of targets) {
        const dest = await assertSafeKnowledgeWriteTarget(rootPath, image.relativePath);
        if (!rollback.has(dest)) {
          rollback.set(
            dest,
            await fs.readFile(dest).catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return null;
              throw error;
            }),
          );
        }
        if (this.overrides.mkdir) await this.overrides.mkdir(path.dirname(dest));
        else await fs.mkdir(path.dirname(dest), { recursive: true });
        await writeFileAtomic(dest, image.bytes);
        const written = await fs.readFile(dest);
        const expected = image.sha256 || createHash('sha256').update(image.bytes).digest('hex');
        const actual = createHash('sha256').update(written).digest('hex');
        if (actual !== expected) {
          throw new AppError('KNOWLEDGE_WRITE_INTEGRITY', `post-write hash mismatch for ${dest}.`);
        }
        if ((await fs.lstat(dest)).isSymbolicLink()) {
          throw new AppError('KNOWLEDGE_WRITE_PATH_REJECTED', `refusing symlink/junction write path ${dest}.`);
        }
      }
    } catch (error) {
      await rollbackWrittenImages(rootPath, rollback);
      throw error;
    }
    return rollback;
  }

  async promote(input: KnowledgePromoteInput): Promise<KnowledgeCardRecord> {
    assertHumanConfirmation(input.confirmation, input.permissionMode);
    assertFixedIsNotVerified(input.card, input.to);
    const current = input.card.lifecycle;
    if (current === 'draft') {
      throw new AppError('KNOWLEDGE_LIFECYCLE_INVALID', 'Draft cannot promote; create a Candidate first.');
    }
    if (input.to === 'verified' && current !== 'candidate' && current !== 'verified') {
      throw new AppError('KNOWLEDGE_LIFECYCLE_INVALID', `cannot promote ${current} to verified.`);
    }
    if (input.to === 'promoted' && current !== 'verified' && current !== 'promoted') {
      throw new AppError('KNOWLEDGE_LIFECYCLE_INVALID', `cannot promote ${current} to promoted.`);
    }
    if (input.to === 'verified' && input.card.type === 'case') {
      const missing = missingCaseChapters(input.card.chapters);
      if (missing.length > 0) {
        throw new AppError(
          'KNOWLEDGE_LIFECYCLE_INVALID',
          `case cannot be verified; missing chapters: ${missing.join(',')}`,
        );
      }
    }
    return this.write({
      spaceId: input.spaceId,
      card: { ...input.card, lifecycle: input.to },
      permissionMode: input.permissionMode,
      confirmation: input.confirmation,
    });
  }
}

export const knowledgeWriteService = new KnowledgeWriteService({
  listSpaces: () => knowledgeQueryService.listSpaces(),
  index: knowledgeIndexService,
  now: () => new Date(),
});
