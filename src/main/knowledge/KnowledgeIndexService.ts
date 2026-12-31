import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { appPathService } from '../runtime/AppPathService';
import { projectWorkspaceStore } from '../sessions/store/sessionStores';
import { StorageIo } from '../runtime/StorageIo';
import { parseKnowledgeFrontmatter } from './knowledgeCardSchema';
import { KnowledgeIndexSnapshotSchema } from './knowledgeIndexSchema';
import { knowledgeCorpusHash, type KnowledgeIndexEntry, type KnowledgeIndexSnapshot } from './knowledgeLanes';
import { extractPreview, toPosixRelative, walkMarkdownFiles } from './knowledgeFs';
import type { KnowledgeOperationOptions } from './knowledgeOperations';
import type { KnowledgeSpace } from '@shared/types/knowledge';

export interface KnowledgeIndexDependencies {
  listSpaces(): KnowledgeSpace[];
  snapshotPath(): string;
  storage: StorageIo;
  now(): Date;
  readFile(filePath: string): Promise<string>;
  statMtime(filePath: string): Promise<number>;
}

const defaultDependencies = (): KnowledgeIndexDependencies => {
  return {
    listSpaces: () => {
      const spaces: KnowledgeSpace[] = [
        {
          spaceId: 'user',
          kind: 'user',
          label: 'User',
          rootPath: appPathService.getUserResourcePaths().knowledgePath,
        },
      ];
      for (const project of projectWorkspaceStore.listProjects()) {
        spaces.push({
          spaceId: `project:${project.projectId}`,
          kind: 'project',
          label: project.name,
          rootPath: project.knowledgePath,
          projectId: project.projectId,
        });
      }
      return spaces;
    },
    snapshotPath: () => path.join(appPathService.getAppStatePaths().appStateRoot, 'knowledge-index.json'),
    storage: new StorageIo(),
    now: () => new Date(),
    readFile: (filePath) => fs.readFile(filePath, 'utf8'),
    statMtime: async (filePath) => Math.trunc((await fs.stat(filePath)).mtimeMs),
  };
};

export function contentHashOf(source: string): string {
  return createHash('sha256').update(source, 'utf8').digest('hex');
}

function toEntry(space: KnowledgeSpace, relativePath: string, source: string, updatedAt: number): KnowledgeIndexEntry {
  const parsed = parseKnowledgeFrontmatter(source, { spaceId: space.spaceId, relativePath });
  const headings = [...source.matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) => match[1].trim());
  const lexical = [parsed.record.title, parsed.body, relativePath].join('\n').toLocaleLowerCase();
  const preview = parsed.record.preview ?? extractPreview(parsed.body);
  return {
    cardId: parsed.record.cardId || `${space.spaceId}:${relativePath}`,
    spaceId: space.spaceId,
    relativePath,
    title: parsed.record.title,
    type: parsed.record.type,
    lifecycle: parsed.record.lifecycle,
    scope: parsed.record.scope ?? {},
    relations: parsed.record.relations ?? [],
    headings,
    lexical,
    updatedAt,
    contentHash: contentHashOf(source),
    sourceStatus: parsed.record.sourceStatus,
    caseId: parsed.record.caseId,
    ...(parsed.record.shaderFingerprints ? { shaderFingerprints: parsed.record.shaderFingerprints } : {}),
    ...(parsed.record.passNames ? { passNames: parsed.record.passNames } : {}),
    ...(preview ? { preview } : {}),
  };
}

function resolveDeps(overrides: Partial<KnowledgeIndexDependencies>): KnowledgeIndexDependencies {
  if (
    overrides.listSpaces &&
    overrides.snapshotPath &&
    overrides.storage &&
    overrides.now &&
    overrides.readFile &&
    overrides.statMtime
  ) {
    return overrides as KnowledgeIndexDependencies;
  }
  return { ...defaultDependencies(), ...overrides };
}

export class KnowledgeIndexService {
  private resolved?: KnowledgeIndexDependencies;

  constructor(private readonly overrides: Partial<KnowledgeIndexDependencies> = {}) {}

  private get dependencies(): KnowledgeIndexDependencies {
    this.resolved ??= resolveDeps(this.overrides);
    return this.resolved;
  }

  /**
   * Reads every card in every space and replaces the snapshot. The snapshot is written once, atomically, after the
   * last card: a rebuild that fails or is cancelled (checked between cards) leaves the previous snapshot in use.
   */
  async rebuild(options: KnowledgeOperationOptions = {}): Promise<KnowledgeIndexSnapshot> {
    const cards = await this.collectEntries(options);
    options.signal?.throwIfAborted();
    const snapshot: KnowledgeIndexSnapshot = {
      revision: knowledgeCorpusHash(cards),
      builtAt: this.dependencies.now().toISOString(),
      cards,
    };
    const filePath = this.dependencies.snapshotPath();
    this.dependencies.storage.ensureDir(path.dirname(filePath));
    this.dependencies.storage.writeJsonAtomic(filePath, snapshot);
    return snapshot;
  }

  getSnapshot(): KnowledgeIndexSnapshot | null {
    return this.dependencies.storage.readJson(this.dependencies.snapshotPath(), KnowledgeIndexSnapshotSchema);
  }

  async computeLiveRevision(): Promise<string> {
    return knowledgeCorpusHash(await this.collectEntries());
  }

  /** Every readable card of every space, sorted by path; unreadable files are skipped. */
  private async collectEntries({ signal, onProgress }: KnowledgeOperationOptions = {}): Promise<KnowledgeIndexEntry[]> {
    const sources: Array<{ space: KnowledgeSpace; relativePath: string; absolutePath: string }> = [];
    for (const space of this.dependencies.listSpaces()) {
      signal?.throwIfAborted();
      const { realRoot, files } = await walkMarkdownFiles(space.rootPath);
      for (const absolutePath of files) {
        const relativePath = toPosixRelative(path.relative(realRoot, absolutePath));
        if (relativePath && !relativePath.startsWith('..')) sources.push({ space, relativePath, absolutePath });
      }
    }
    const cards: KnowledgeIndexEntry[] = [];
    onProgress?.('indexing', 0, sources.length);
    for (const [index, { space, relativePath, absolutePath }] of sources.entries()) {
      signal?.throwIfAborted();
      try {
        const source = await this.dependencies.readFile(absolutePath);
        const updatedAt = await this.dependencies.statMtime(absolutePath);
        cards.push(toEntry(space, relativePath, source, updatedAt));
      } catch {
        // skip unreadable files
      }
      onProgress?.('indexing', index + 1, sources.length);
    }
    cards.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    return cards;
  }

  async isSnapshotStale(snapshot: KnowledgeIndexSnapshot | null = this.getSnapshot()): Promise<boolean> {
    if (!snapshot) return true;
    return snapshot.revision !== (await this.computeLiveRevision());
  }

  async getOrRebuild(): Promise<KnowledgeIndexSnapshot> {
    const snapshot = this.getSnapshot();
    if (snapshot && !(await this.isSnapshotStale(snapshot))) return snapshot;
    return this.rebuild();
  }
}

export const knowledgeIndexService = new KnowledgeIndexService();
