import * as fs from 'fs';
import * as path from 'path';
import { generateShortId, nowMs, sanitizeToken } from '@shared/utils/id';
import { deepFreeze } from '@shared/utils/deepFreeze';
import { AppError } from '@shared/errors/appError';
import { appPathService } from '../../runtime/AppPathService';
import { removeDirectoryAfterLatestWrites, writeFileAtomicLatest } from '../../runtime/atomicFile';
import { hashCaptureFile } from '../../runtime/captureContentHash';
import { safePath } from '../../runtime/replayFileSafety';
import { createExternalCaptureReference, verifyExternalCaptureReference } from '../../runtime/ExternalCaptureReference';
import { ProjectRegistrySchema, SelectionStateSchema } from '../../runtime/projectRegistrySchema';
import { withDirectoryFileLockSync } from './directoryFileLock';
import type { ProjectRegistry, SelectionState } from './storageTypes';
import type { ProjectInputRecord, ProjectRecord, SessionRecord } from '@shared/types/session';
import type { StorageIo } from '../../runtime/StorageIo';

/** Session records the project registry reads: the selected session, startup reconciliation, cached locations. */
export interface ProjectSessionRecords {
  readSessionRecord(sessionId: string): SessionRecord | null;
  listSessions(projectId: string): SessionRecord[];
  /** Session locations found under a previous registry are dropped whenever the registry changes. */
  forgetSessionLocations(): void;
}

/** Conversation turn commits interrupted by a previous run are recovered once the workspace exists. */
export interface ConversationTurnRecovery {
  recoverConversationTurnCommits(): void;
}

export interface ProjectWorkspaceLinks {
  sessions: ProjectSessionRecords;
  turnCommits: ConversationTurnRecovery;
}

function statFileIfExists(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export class ProjectWorkspaceStore {
  private readonly verifiedInputs = new Map<string, { fingerprint: string; sha256: string }>();
  private readonly inputRefreshes = new Map<string, Promise<ProjectInputRecord[]>>();
  private registryCache: { filePath: string; mtimeMs: number; size: number; registry: ProjectRegistry } | null = null;
  private inputReconciler?: (project: ProjectRecord, inputs: ProjectInputRecord[]) => Promise<void>;
  private inputCommitListener?: (projectId: string, inputs: ProjectInputRecord[]) => void;
  private dataRootPath = '';
  private projectsRootPath = '';
  private globalKnowledgePath = '';
  private registryPath = '';
  private selectionPath = '';
  private links!: ProjectWorkspaceLinks;

  constructor(private readonly io: StorageIo) {}

  /** Wired once by the storage composition root (`sessionStores.ts`): the stores reference each other. */
  connect(links: ProjectWorkspaceLinks): void {
    this.links = links;
  }

  setInputReconciler(callback: (project: ProjectRecord, inputs: ProjectInputRecord[]) => Promise<void>): void {
    this.inputReconciler = callback;
  }
  setInputCommitListener(callback: (projectId: string, inputs: ProjectInputRecord[]) => void): void {
    this.inputCommitListener = callback;
  }

  getWorkspacePath(): string {
    this.syncRuntimePaths();
    return this.dataRootPath;
  }

  getGlobalKnowledgePath(): string {
    this.syncRuntimePaths();
    return this.globalKnowledgePath;
  }

  async initializeWorkspace(): Promise<void> {
    this.syncRuntimePaths();
    this.io.ensureDir(this.dataRootPath);
    this.io.ensureDir(this.projectsRootPath);
    this.ensureRegistry();
    this.ensureSelection();
    this.io.ensureDir(this.globalKnowledgePath);
    this.links.turnCommits.recoverConversationTurnCommits();
    // Reading every project's sessions once reconciles their records (default titles) before anything lists them.
    for (const project of this.listProjects()) this.links.sessions.listSessions(project.projectId);
  }

  listProjects(): ProjectRecord[] {
    return this.readRegistry()
      .projects.slice()
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async createProject(rootPath: string): Promise<ProjectRecord> {
    if (!path.isAbsolute(rootPath)) throw new AppError('PROJECT_ROOT_ABSOLUTE_REQUIRED');
    const resolvedRootPath = path.resolve(rootPath);
    if (!fs.existsSync(resolvedRootPath) || !fs.statSync(resolvedRootPath).isDirectory()) {
      throw new Error(`Project root is not a directory: ${resolvedRootPath}`);
    }
    const normalizedRootPath = fs.realpathSync.native(resolvedRootPath);
    const projectName = path.basename(normalizedRootPath) || normalizedRootPath;
    const { resourcePath, knowledgePath, inputsPath } = this.ensureProjectResourceLayout(normalizedRootPath);
    const inputs = await this.collectProjectInputs(inputsPath);
    const timestamp = nowMs();
    let result: ProjectRecord | undefined;
    this.mutateRegistry((registry) => {
      const existing = registry.projects.find((project) => project.rootPath === normalizedRootPath);
      if (existing) {
        result = existing;
        return;
      }
      const project: ProjectRecord = {
        projectId: `proj_${generateShortId()}`,
        name: projectName,
        rootPath: normalizedRootPath,
        slug: this.createUniqueProjectSlug(projectName, registry.projects),
        resourcePath,
        knowledgePath,
        inputsPath,
        inputs,
        inputsUpdatedAt: timestamp,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      registry.projects.push(project);
      result = project;
    });
    if (!result) {
      throw new Error(`Failed to create project: ${normalizedRootPath}`);
    }
    this.io.ensureDir(this.getProjectDataPath(result));
    this.io.ensureDir(this.getProjectSessionsRoot(result));
    this.writeProjectMetadata(result);
    this.setCurrentProjectId(result.projectId);
    return result;
  }

  renameProject(projectId: string, newName: string): ProjectRecord {
    let target: ProjectRecord | undefined;
    this.mutateRegistry((registry) => {
      target = registry.projects.find((project) => project.projectId === projectId);
      if (!target) {
        throw new Error(`Project not found: ${projectId}`);
      }
      target.name = newName;
      target.updatedAt = nowMs();
    });
    if (!target) {
      throw new Error(`Project not found: ${projectId}`);
    }
    this.writeProjectMetadata(target);
    return target;
  }

  async removeProject(projectId: string): Promise<void> {
    let target: ProjectRecord | undefined;
    this.mutateRegistry((registry) => {
      target = registry.projects.find((project) => project.projectId === projectId);
      if (!target) return;
      registry.projects = registry.projects.filter((project) => project.projectId !== projectId);
    });
    if (!target) return;

    await removeDirectoryAfterLatestWrites(this.getProjectDataPath(target));

    const selection = this.readSelection();
    if (selection.projectId === projectId) {
      selection.projectId = null;
      selection.sessionId = null;
      this.writeSelection(selection);
    }
  }

  getProjectById(projectId: string): ProjectRecord | null {
    return this.readRegistry().projects.find((project) => project.projectId === projectId) || null;
  }

  async listProjectInputs(projectId: string): Promise<ProjectInputRecord[]> {
    const project = this.getProjectById(projectId);
    if (!project) return [];
    return this.refreshProjectInputs(projectId);
  }

  async refreshProjectInputs(projectId: string): Promise<ProjectInputRecord[]> {
    return this.queueInputUpdate(projectId, () => this.refreshInputsNow(projectId));
  }

  private async queueInputUpdate(
    projectId: string,
    operation: () => Promise<ProjectInputRecord[]>,
  ): Promise<ProjectInputRecord[]> {
    const previous = this.inputRefreshes.get(projectId) ?? Promise.resolve([]);
    const next = previous.catch(() => []).then(operation);
    this.inputRefreshes.set(projectId, next);
    try {
      return await next;
    } finally {
      if (this.inputRefreshes.get(projectId) === next) this.inputRefreshes.delete(projectId);
    }
  }

  private async refreshInputsNow(projectId: string): Promise<ProjectInputRecord[]> {
    const project = this.getProjectById(projectId);
    if (!project) return [];

    await fs.promises.access(project.rootPath);
    await safePath(project.rootPath, project.inputsPath);
    const normalizedProject = this.normalizeProjectRecord(project);
    const inputs = [
      ...(await this.collectProjectInputs(normalizedProject.inputsPath)),
      ...(await Promise.all(
        project.inputs.filter((input) => input.source === 'external_reference').map(verifyExternalCaptureReference),
      )),
    ];
    return this.commitProjectInputs(project, inputs);
  }

  private async commitProjectInputs(
    project: ProjectRecord,
    inputs: ProjectInputRecord[],
  ): Promise<ProjectInputRecord[]> {
    const projectId = project.projectId;
    const nextProject: ProjectRecord = {
      ...this.normalizeProjectRecord(project),
      inputs,
      inputsUpdatedAt: nowMs(),
    };
    if (this.inputReconciler)
      nextProject.replayCleanupPending = {
        requestedAt: project.replayCleanupPending?.requestedAt ?? nowMs(),
        captureHashes: [
          ...new Set([
            ...project.inputs.flatMap((input) => (input.contentSha256 ? [input.contentSha256] : [])),
            ...(project.replayCleanupPending?.captureHashes ?? []),
          ]),
        ],
      };
    // A complete filesystem scan defines the active inputs even if subsequent native/cache cleanup fails.
    this.persistProject(nextProject);
    this.inputCommitListener?.(projectId, inputs);
    if (this.inputReconciler) {
      try {
        await this.inputReconciler(project, inputs);
        const { replayCleanupPending: _cleared, ...cleanedProject } = nextProject;
        this.persistProject(cleanedProject);
      } catch (error) {
        const erroredProject: ProjectRecord = {
          ...nextProject,
          replayCleanupPending: {
            ...nextProject.replayCleanupPending!,
            error: error instanceof Error ? error.message : String(error),
          },
        };
        this.persistProject(erroredProject);
        throw error;
      }
    }
    return nextProject.inputs;
  }

  async importProjectInputs(projectId: string, filePaths: string[]): Promise<ProjectInputRecord[]> {
    const project = this.getProjectById(projectId);
    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }

    const normalizedProject = this.normalizeProjectRecord(project);
    this.io.ensureDir(normalizedProject.inputsPath);

    for (const filePath of filePaths) {
      const sourcePath = path.resolve(filePath);
      if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
        continue;
      }
      if (path.extname(sourcePath).toLowerCase() !== '.rdc') {
        continue;
      }

      const targetPath = this.resolveImportedInputPath(normalizedProject.inputsPath, path.basename(sourcePath));
      fs.copyFileSync(sourcePath, targetPath);
    }

    return this.refreshProjectInputs(projectId);
  }

  async referenceProjectInput(projectId: string, filePath: string): Promise<ProjectInputRecord[]> {
    return this.queueInputUpdate(projectId, async () => {
      const project = this.getProjectById(projectId);
      if (!project) throw new AppError('PROJECT_NOT_FOUND');
      const registered = await createExternalCaptureReference(filePath);
      const previous = project.inputs.find((entry) => entry.inputId === registered.inputId);
      const input = { ...registered, discoveredAt: previous?.discoveredAt ?? registered.discoveredAt };
      // Re-registration is explicit; refresh never silently accepts changed bytes.
      const inputs = [
        ...(await this.collectProjectInputs(project.inputsPath)),
        ...(await Promise.all(
          project.inputs
            .filter((entry) => entry.source === 'external_reference' && entry.inputId !== input.inputId)
            .map(verifyExternalCaptureReference),
        )),
        input,
      ];
      return this.commitProjectInputs(project, inputs);
    });
  }

  async detachProjectInputReference(projectId: string, inputId: string): Promise<ProjectInputRecord[]> {
    return this.queueInputUpdate(projectId, async () => {
      const project = this.getProjectById(projectId);
      const input = project?.inputs.find((entry) => entry.inputId === inputId);
      if (!project || input?.source !== 'external_reference') throw new AppError('CAPTURE_REFERENCE_NOT_FOUND');
      const inputs = project.inputs.filter((entry) => entry.inputId !== inputId);
      // Never touch the source file, even when it is missing or has changed.
      return this.commitProjectInputs(project, inputs);
    });
  }

  getCurrentProjectId(): string | null {
    return this.readSelection().projectId;
  }

  setCurrentProjectId(projectId: string | null): void {
    const selection = this.readSelection();
    selection.projectId = projectId;
    if (!projectId) {
      selection.sessionId = null;
    } else if (selection.sessionId) {
      const selectedSession = this.links.sessions.readSessionRecord(selection.sessionId);
      if (!selectedSession || selectedSession.projectId !== projectId) {
        selection.sessionId = null;
      }
    }
    this.writeSelection(selection);
  }

  getCurrentSessionId(): string | null {
    return this.readSelection().sessionId;
  }

  setCurrentSessionId(sessionId: string | null): void {
    const selection = this.readSelection();
    selection.sessionId = sessionId;
    if (sessionId) {
      const session = this.links.sessions.readSessionRecord(sessionId);
      if (session) {
        selection.projectId = session.projectId;
      }
    }
    this.writeSelection(selection);
  }

  syncRuntimePaths(): void {
    const paths = appPathService.getRuntimePaths();
    const registryPath = path.join(paths.projectsPath, 'registry.json');
    if (registryPath !== this.registryPath) {
      this.links.sessions.forgetSessionLocations();
      this.registryCache = null;
    }
    this.dataRootPath = paths.appStateRoot;
    this.projectsRootPath = paths.projectsPath;
    this.globalKnowledgePath = paths.knowledgePath;
    this.registryPath = registryPath;
    this.selectionPath = path.join(this.projectsRootPath, 'selection.json');
  }

  private ensureRegistry(): void {
    if (fs.existsSync(this.registryPath)) {
      return;
    }

    this.writeRegistry({ projects: [] });
  }

  private ensureSelection(): void {
    if (fs.existsSync(this.selectionPath)) {
      return;
    }

    this.io.writeJsonAtomic(this.selectionPath, {
      projectId: null,
      sessionId: null,
    } satisfies SelectionState);
  }

  readRegistry(): ProjectRegistry {
    const stat = statFileIfExists(this.registryPath);
    if (
      stat &&
      this.registryCache &&
      this.registryCache.filePath === this.registryPath &&
      this.registryCache.mtimeMs === stat.mtimeMs &&
      this.registryCache.size === stat.size
    ) {
      return structuredClone(this.registryCache.registry);
    }
    return this.withRegistryLock(() => {
      const lockedStat = statFileIfExists(this.registryPath);
      if (
        lockedStat &&
        this.registryCache &&
        this.registryCache.filePath === this.registryPath &&
        this.registryCache.mtimeMs === lockedStat.mtimeMs &&
        this.registryCache.size === lockedStat.size
      ) {
        return structuredClone(this.registryCache.registry);
      }
      const loaded = this.io.readJson(this.registryPath, ProjectRegistrySchema);
      if (!loaded) {
        const empty: ProjectRegistry = { projects: [] };
        this.persistRegistryUnlocked(empty);
        return empty;
      }

      const registry: ProjectRegistry = { projects: loaded.projects };
      const normalizedProjects = registry.projects.map((project) => this.normalizeProjectRecord(project));
      const changed = JSON.stringify(normalizedProjects) !== JSON.stringify(registry.projects);
      registry.projects = normalizedProjects;
      if (changed) {
        this.persistRegistryUnlocked(registry);
      } else if (lockedStat) {
        this.registryCache = {
          filePath: this.registryPath,
          mtimeMs: lockedStat.mtimeMs,
          size: lockedStat.size,
          registry: deepFreeze(structuredClone(registry)),
        };
      }
      return registry;
    });
  }

  writeRegistry(registry: ProjectRegistry): void {
    this.withRegistryLock(() => this.persistRegistryUnlocked(registry));
  }

  private withRegistryLock<T>(operation: () => T): T {
    return withDirectoryFileLockSync(
      path.dirname(this.registryPath),
      {
        lockFileName: '.registry.lock',
        timeoutCode: 'PROJECT_REGISTRY_LOCK_TIMEOUT',
      },
      operation,
    );
  }

  private loadRegistryUnlocked(): ProjectRegistry {
    const loaded = this.io.readJson(this.registryPath, ProjectRegistrySchema);
    if (!loaded) {
      return { projects: [] };
    }
    return { projects: loaded.projects.map((project) => this.normalizeProjectRecord(project)) };
  }

  /** The only registry write; session locations found from the previous registry are dropped with it. */
  private persistRegistryUnlocked(registry: ProjectRegistry): void {
    this.links.sessions.forgetSessionLocations();
    this.io.writeJsonAtomic(this.registryPath, registry);
    const stat = statFileIfExists(this.registryPath);
    this.registryCache = stat
      ? {
          filePath: this.registryPath,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          registry: deepFreeze(structuredClone(registry)),
        }
      : null;
  }

  private mutateRegistry(mutator: (registry: ProjectRegistry) => void): ProjectRegistry {
    return this.withRegistryLock(() => {
      const registry = this.loadRegistryUnlocked();
      mutator(registry);
      this.persistRegistryUnlocked(registry);
      return registry;
    });
  }

  readSelection(): SelectionState {
    const loaded = this.io.readJson(this.selectionPath, SelectionStateSchema);
    if (!loaded) {
      const empty: SelectionState = {
        projectId: null,
        sessionId: null,
      };
      this.writeSelection(empty);
      return empty;
    }
    return { projectId: loaded.projectId, sessionId: loaded.sessionId };
  }

  writeSelection(selection: SelectionState): void {
    this.io.writeJsonAtomic(this.selectionPath, selection);
  }

  writeProjectMetadata(project: ProjectRecord): void {
    const normalizedProject = this.normalizeProjectRecord(project);
    const projectPath = this.getProjectDataPath(normalizedProject);
    this.io.ensureDir(projectPath);
    // A readable copy of the registry entry beside the project's data; the registry stays the record.
    writeFileAtomicLatest(path.join(projectPath, 'project.json'), JSON.stringify(normalizedProject, null, 2));
    appPathService.initializeProjectRdc(normalizedProject.rootPath);
  }

  touchProject(projectId: string, lastSessionId?: string | null, updatedAt: number = nowMs()): void {
    let project: ProjectRecord | undefined;
    this.mutateRegistry((registry) => {
      registry.projects = registry.projects.map((entry) => {
        if (entry.projectId !== projectId) return entry;
        const nextLastSessionId = lastSessionId === undefined ? entry.lastSessionId : lastSessionId || undefined;
        return {
          ...entry,
          updatedAt,
          lastSessionId: nextLastSessionId,
        };
      });
      project = registry.projects.find((item) => item.projectId === projectId);
    });
    if (project) {
      this.writeProjectMetadata(project);
    }
  }

  getProjectDataPath(project: ProjectRecord | string): string {
    const target = typeof project === 'string' ? this.getProjectById(project) : project;
    if (!target) {
      throw new Error(`Project not found: ${project}`);
    }
    return path.join(this.projectsRootPath, target.slug);
  }

  getProjectSessionsRoot(project: ProjectRecord | string): string {
    const target = typeof project === 'string' ? this.getProjectById(project) : project;
    if (!target) {
      throw new Error(`Project not found: ${project}`);
    }
    return path.join(appPathService.getAppStatePaths().sessionsPath, target.projectId);
  }

  ensureProjectSessionsRoot(project: ProjectRecord | string): string {
    const target = typeof project === 'string' ? this.getProjectById(project) : project;
    if (!target) {
      throw new Error(`Project not found: ${project}`);
    }

    const sessionsRoot = this.getProjectSessionsRoot(target);
    this.io.ensureDir(sessionsRoot);

    return sessionsRoot;
  }

  private createUniqueProjectSlug(projectName: string, existingProjects: ProjectRecord[]): string {
    const baseSlug = sanitizeToken(projectName.toLowerCase()) || 'project';
    const existingSlugs = new Set(existingProjects.map((project) => project.slug));
    if (!existingSlugs.has(baseSlug)) {
      return baseSlug;
    }

    let counter = 2;
    while (existingSlugs.has(`${baseSlug}-${counter}`)) {
      counter += 1;
    }
    return `${baseSlug}-${counter}`;
  }

  persistProject(project: ProjectRecord): void {
    this.mutateRegistry((registry) => {
      registry.projects = registry.projects.map((entry) => (entry.projectId === project.projectId ? project : entry));
    });
    this.writeProjectMetadata(project);
  }

  private ensureProjectResourceLayout(rootPath: string): {
    resourcePath: string;
    knowledgePath: string;
    inputsPath: string;
  } {
    const projectPaths = appPathService.initializeProjectRdc(rootPath);
    return {
      resourcePath: projectPaths.projectRdcRoot,
      knowledgePath: projectPaths.knowledgePath,
      inputsPath: projectPaths.inputsPath,
    };
  }

  normalizeProjectRecord(project: ProjectRecord): ProjectRecord {
    const resolvedRoot = path.resolve(project.rootPath);
    let rootPath = resolvedRoot;
    try {
      if (fs.existsSync(resolvedRoot)) {
        rootPath = fs.realpathSync.native(resolvedRoot);
      }
    } catch {
      rootPath = resolvedRoot;
    }
    // Normalizing registry metadata must not recreate an offline or externally removed project.
    const projectPaths = appPathService.getProjectRdcPaths(rootPath);
    const resourcePath = projectPaths.projectRdcRoot;
    const { knowledgePath, inputsPath } = projectPaths;
    return {
      ...project,
      rootPath,
      resourcePath,
      knowledgePath,
      inputsPath,
      inputs: Array.isArray(project.inputs) ? project.inputs : [],
      inputsUpdatedAt: project.inputsUpdatedAt || nowMs(),
    };
  }

  private static readonly PROJECT_INPUTS_MAX_DEPTH = 8;
  private static readonly PROJECT_INPUTS_MAX_ENTRIES = 2000;
  private static readonly PROJECT_INPUTS_YIELD_EVERY = 64;

  private async collectProjectInputs(inputsPath: string): Promise<ProjectInputRecord[]> {
    const projectRoot = path.resolve(inputsPath, '..', '..');
    await fs.promises.access(projectRoot);
    await safePath(projectRoot, inputsPath);
    try {
      await fs.promises.access(inputsPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }

    const records: ProjectInputRecord[] = [];
    let visited = 0;

    const walk = async (dirPath: string, depth: number): Promise<void> => {
      if (depth > ProjectWorkspaceStore.PROJECT_INPUTS_MAX_DEPTH) {
        throw new AppError(
          'PROJECT_INPUTS_BUDGET_EXCEEDED',
          `maxDepth ${ProjectWorkspaceStore.PROJECT_INPUTS_MAX_DEPTH} exceeded under ${inputsPath}`,
        );
      }
      const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        visited += 1;
        if (visited > ProjectWorkspaceStore.PROJECT_INPUTS_MAX_ENTRIES) {
          throw new AppError(
            'PROJECT_INPUTS_BUDGET_EXCEEDED',
            `maxEntries ${ProjectWorkspaceStore.PROJECT_INPUTS_MAX_ENTRIES} exceeded under ${inputsPath}`,
          );
        }
        if (visited % ProjectWorkspaceStore.PROJECT_INPUTS_YIELD_EVERY === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }

        const fullPath = path.join(dirPath, entry.name);
        await safePath(projectRoot, fullPath);
        if (entry.isSymbolicLink()) throw new AppError('PROJECT_INPUTS_UNSAFE_LINK');
        if (entry.isDirectory()) {
          await walk(fullPath, depth + 1);
          continue;
        }
        if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.rdc') {
          continue;
        }

        const stats = await fs.promises.stat(fullPath);
        const fingerprint = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
        const cached = this.verifiedInputs.get(fullPath);
        const contentSha256 =
          cached?.fingerprint === fingerprint ? cached.sha256 : (await hashCaptureFile(fullPath)).sha256;
        this.verifiedInputs.set(fullPath, { fingerprint, sha256: contentSha256 });
        records.push({
          inputId: this.createProjectInputId(inputsPath, fullPath),
          fileName: path.basename(fullPath),
          filePath: fullPath,
          source: 'project_resource',
          discoveredAt: stats.birthtimeMs || stats.ctimeMs || stats.mtimeMs,
          lastModifiedAt: stats.mtimeMs,
          size: stats.size,
          contentSha256,
        });
      }
    };

    await walk(inputsPath, 0);
    return records.sort((a, b) => a.fileName.localeCompare(b.fileName));
  }

  private createProjectInputId(inputsPath: string, filePath: string): string {
    const relativePath = path.relative(inputsPath, filePath).replace(/[\\/]+/g, '_');
    const sanitized = sanitizeToken(relativePath.toLowerCase().replace(/\.rdc$/i, ''));
    return `input_${sanitized || generateShortId()}`;
  }

  private resolveImportedInputPath(inputsPath: string, fileName: string): string {
    const extension = path.extname(fileName);
    const baseName = path.basename(fileName, extension);
    let candidate = path.join(inputsPath, fileName);
    let counter = 2;
    while (fs.existsSync(candidate)) {
      candidate = path.join(inputsPath, `${baseName}-${counter}${extension}`);
      counter += 1;
    }
    return candidate;
  }
}
