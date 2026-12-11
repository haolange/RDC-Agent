import * as fs from 'fs';
import * as path from 'path';
import { generateRunId, generateShortId, nowMs, sanitizeToken } from '@shared/utils/id';
import { AppError } from '@shared/errors/appError';
import { toPersistedRun } from '../run/runRecord/runRecordSchema';
import {
  readPersistedRun as loadPersistedRun,
  toRunSummary,
  writeRunFiles as persistRunFiles,
} from '../run/sessionRunPersistence';
import { renameWithRetrySync } from '../../platform/fileRename';
import { removeDirectoryAfterLatestWrites } from '../../runtime/atomicFile';
import { mainThreadHealth } from '../../runtime/mainThreadHealth';
import { SESSION_ARTIFACT_ROOT_DIR } from '../artifacts/sessionArtifactContract';
import { SessionRecordSchema, toSessionAttachmentManifest } from './storageSchema';
import { reconcileProjectSessionTitles } from './sessionRecordReconcile';
import { sessionRevisions } from './SessionRevisionRegistry';
import type { ConversationMessage } from '@shared/types/conversation';
import type { ConversationBranchState } from '@shared/types/conversationBranch';
import type {
  CaptureDescriptor,
  MissionKind,
  ProjectRecord,
  RunSummary,
  SessionRecord,
  SessionRecordSnapshot,
} from '@shared/types/session';
import type { PersistedRunRecord } from './storageTypes';
import type { ReservedStagedConversationSession, StagedConversationSessionCommit } from './storageCommitTypes';
import type { ProjectWorkspaceStore } from './ProjectWorkspaceStore';
import type { ConversationHistoryStore } from './ConversationHistoryStore';
import type { StorageIo } from '../../runtime/StorageIo';

/** What session records need from storage: file I/O and the project registry that places them. */
export interface SessionRecordHost {
  io: StorageIo;
  projects: Pick<
    ProjectWorkspaceStore,
    | 'getProjectById'
    | 'listProjects'
    | 'ensureProjectSessionsRoot'
    | 'touchProject'
    | 'readSelection'
    | 'writeSelection'
    | 'getCurrentProjectId'
    | 'setCurrentProjectId'
    | 'setCurrentSessionId'
  >;
}

/** Per-session state another domain keeps outside the session directory; it is removed with the session. */
export interface SessionSideChannel {
  removeSession(sessionId: string): void;
}

export interface SessionRecordLinks {
  /** Copies a staged session's turn attachments. */
  attachments: Pick<ConversationHistoryStore, 'copyAttachmentsForTurn'>;
}

const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isSafeRunId(runId: string): boolean {
  if (!runId || typeof runId !== 'string') return false;
  if (runId === '.' || runId === '..') return false;
  if (runId.includes('/') || runId.includes('\\') || runId.includes('\0')) return false;
  if (path.isAbsolute(runId)) return false;
  return SAFE_RUN_ID_RE.test(runId);
}

export class SessionRecordStore {
  /** The project each session was last found under; see `findSessionLocation`. */
  private readonly sessionProjects = new Map<string, ProjectRecord>();
  /**
   * The sessions root of each project whose auto-generated titles were last found in order. Every write that can
   * put them out of order (a session created, committed, removed or retitled) forgets the project, so a read of one
   * session reads one file instead of every session of its project.
   */
  private readonly alignedTitles = new Map<string, string>();

  private links!: SessionRecordLinks;
  private readonly sideChannels: SessionSideChannel[] = [];

  constructor(private readonly host: SessionRecordHost) {}

  /** Wired once by the storage composition root (`sessionStores.ts`): the stores reference each other. */
  connect(links: SessionRecordLinks): void {
    this.links = links;
  }

  /** Bound by the process composition root (`src/main/index.ts`) for the agent runtime's per-session files. */
  addSideChannels(channel: SessionSideChannel): void {
    this.sideChannels.push(channel);
  }

  /** The side channels stop their writers first, so nothing new is queued while the directory goes. */
  async removeSession(sessionId: string): Promise<void> {
    const location = this.findSessionLocation(sessionId);
    if (!location) return;

    this.removeSessionSideChannels(sessionId);
    this.alignedTitles.delete(location.project.projectId);

    await removeDirectoryAfterLatestWrites(location.sessionPath);
    this.sessionProjects.delete(sessionId);
    sessionRevisions.forget(sessionId);

    const selection = this.host.projects.readSelection();
    if (selection.sessionId === sessionId) {
      selection.sessionId = null;
      this.host.projects.writeSelection(selection);
    }

    // 删除会话后，若 lastSessionId 仍指向被删会话，收敛到剩余会话之首或置空，
    // 避免 registry.lastSessionId 与实际会话列表脱节导致 sidebar 显示 stale。
    const projectId = location.project.projectId;
    const wasLastSession = location.project.lastSessionId === sessionId;
    if (wasLastSession) {
      const remaining = this.listSessions(projectId);
      this.host.projects.touchProject(projectId, remaining[0]?.sessionId ?? null);
    } else {
      this.host.projects.touchProject(projectId);
    }
  }

  private removeSessionSideChannels(sessionId: string): void {
    for (const channel of this.sideChannels) channel.removeSession(sessionId);
  }

  listSessions(projectId: string): SessionRecord[] {
    const project = this.host.projects.getProjectById(projectId);
    if (!project) return [];
    return this.reconcileTitles(project).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Every session of a project, with auto-generated titles renumbered in creation order. */
  private reconcileTitles(project: ProjectRecord): SessionRecord[] {
    const sessions = mainThreadHealth.track('sessions.reconcileTitles', () =>
      reconcileProjectSessionTitles(
        this.host,
        project,
        (session, sessionPath) => this.normalizeSessionRecord(session, sessionPath),
        (rewritten) => sessionRevisions.written(rewritten),
      ),
    );
    this.alignedTitles.set(project.projectId, this.host.projects.ensureProjectSessionsRoot(project));
    return sessions;
  }

  createSession(projectId: string, title?: string, goal: string = ''): SessionRecord {
    const project = this.host.projects.getProjectById(projectId);
    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }

    const timestamp = nowMs();
    const session: SessionRecord = {
      sessionId: `sess_${generateShortId()}`,
      projectId,
      title: this.normalizeSessionTitle(projectId, title),
      goal,
      sessionPath: '',
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    const sessionPath = path.join(this.host.projects.ensureProjectSessionsRoot(project), session.sessionId);
    session.sessionPath = sessionPath;
    this.alignedTitles.delete(projectId);
    this.host.io.ensureDir(sessionPath);
    this.host.io.ensureDir(path.join(sessionPath, 'attachments'));
    this.host.io.ensureDir(path.join(sessionPath, 'timeline'));
    this.host.io.ensureDir(path.join(sessionPath, 'runs'));
    this.host.io.writeJsonAtomic(path.join(sessionPath, 'session.json'), session);
    if (!fs.existsSync(path.join(sessionPath, 'action_chain.jsonl'))) {
      fs.writeFileSync(path.join(sessionPath, 'action_chain.jsonl'), '', 'utf-8');
    }
    if (!fs.existsSync(path.join(sessionPath, 'conversation.jsonl'))) {
      fs.writeFileSync(path.join(sessionPath, 'conversation.jsonl'), '', 'utf-8');
    }
    if (!fs.existsSync(path.join(sessionPath, 'attachments.json'))) {
      this.host.io.writeJsonAtomic(path.join(sessionPath, 'attachments.json'), toSessionAttachmentManifest([]));
    }
    this.host.projects.touchProject(project.projectId, session.sessionId, timestamp);
    this.host.projects.setCurrentProjectId(projectId);
    this.host.projects.setCurrentSessionId(session.sessionId);
    sessionRevisions.written(session);

    return session;
  }

  allocateStagedConversationSession(
    projectId: string,
    title: string,
    requestId: string,
    turnId: string,
  ): ReservedStagedConversationSession {
    const project = this.host.projects.getProjectById(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    const timestamp = nowMs();
    const sessionId = `sess_${generateShortId()}`;
    const sessionsRoot = this.host.projects.ensureProjectSessionsRoot(project);
    const finalPath = path.join(sessionsRoot, sessionId);
    const stagingPath = path.join(
      sessionsRoot,
      `.turn-staging-${sanitizeToken(requestId).slice(0, 48) || generateShortId()}-${sessionId}`,
    );
    return {
      session: {
        sessionId,
        projectId,
        title: this.normalizeSessionTitle(projectId, title),
        goal: '',
        sessionPath: finalPath,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      requestId,
      turnId,
      stagingPath,
      finalPath,
    };
  }

  beginStagedConversationSession(
    projectId: string,
    title: string,
    sourceAttachmentPaths: string[],
    requestId: string,
    turnId: string,
    options?: {
      reserved?: ReservedStagedConversationSession;
      plannedAttachments?: import('@shared/types/session').SessionAttachmentRecord[];
    },
  ): StagedConversationSessionCommit {
    const reserved = options?.reserved ?? this.allocateStagedConversationSession(projectId, title, requestId, turnId);
    const { session, stagingPath, finalPath } = reserved;
    if (fs.existsSync(stagingPath)) fs.rmSync(stagingPath, { recursive: true, force: true });
    this.host.io.ensureDir(path.join(stagingPath, 'attachments'));
    this.host.io.ensureDir(path.join(stagingPath, 'timeline'));
    this.host.io.ensureDir(path.join(stagingPath, 'runs'));
    try {
      const attachments = options?.plannedAttachments
        ? this.copyPlannedAttachments(
            sourceAttachmentPaths,
            options.plannedAttachments,
            path.join(stagingPath, 'attachments'),
          )
        : this.links.attachments.copyAttachmentsForTurn(
            session,
            sourceAttachmentPaths,
            path.join(stagingPath, 'attachments'),
            path.join(finalPath, 'attachments'),
          );
      return { session, requestId, turnId, stagingPath, finalPath, attachments };
    } catch (error) {
      fs.rmSync(stagingPath, { recursive: true, force: true });
      throw error;
    }
  }

  private copyPlannedAttachments(
    sourceAttachmentPaths: string[],
    planned: import('@shared/types/session').SessionAttachmentRecord[],
    physicalAttachmentsDir: string,
  ): import('@shared/types/session').SessionAttachmentRecord[] {
    for (let index = 0; index < planned.length; index += 1) {
      const sourcePath = path.resolve(sourceAttachmentPaths[index]!);
      const targetPath = path.join(physicalAttachmentsDir, path.basename(planned[index]!.filePath));
      fs.copyFileSync(sourcePath, targetPath);
    }
    return planned;
  }

  commitStagedConversationSession(
    commit: StagedConversationSessionCommit,
    history: ConversationMessage[],
    branchState: ConversationBranchState | null,
  ): SessionRecord {
    return mainThreadHealth.track('sessions.commitStaged', () =>
      this.commitStagedSessionFiles(commit, history, branchState),
    );
  }

  private commitStagedSessionFiles(
    commit: StagedConversationSessionCommit,
    history: ConversationMessage[],
    branchState: ConversationBranchState | null,
  ): SessionRecord {
    if (!fs.existsSync(commit.stagingPath) || fs.existsSync(commit.finalPath)) {
      throw new Error('Staged conversation session is no longer commit-ready.');
    }
    this.host.io.writeJsonAtomic(path.join(commit.stagingPath, 'session.json'), commit.session);
    this.host.io.writeJsonlAtomic(path.join(commit.stagingPath, 'conversation.jsonl'), history);
    this.host.io.writeJsonAtomic(
      path.join(commit.stagingPath, 'attachments.json'),
      toSessionAttachmentManifest(commit.attachments),
    );
    this.host.io.writeUtf8Atomic(path.join(commit.stagingPath, 'action_chain.jsonl'), '');
    if (branchState) {
      this.host.io.writeJsonAtomic(path.join(commit.stagingPath, 'conversation-branches.json'), branchState);
    }
    this.alignedTitles.delete(commit.session.projectId);
    renameWithRetrySync(commit.stagingPath, commit.finalPath);
    this.host.projects.touchProject(commit.session.projectId, commit.session.sessionId, commit.session.updatedAt);
    this.host.projects.setCurrentProjectId(commit.session.projectId);
    this.host.projects.setCurrentSessionId(commit.session.sessionId);
    sessionRevisions.written(commit.session);
    return commit.session;
  }

  rollbackStagedConversationSession(commit: StagedConversationSessionCommit): void {
    if (fs.existsSync(commit.stagingPath)) fs.rmSync(commit.stagingPath, { recursive: true, force: true });
  }

  readSession(sessionId: string): SessionRecord | null {
    return this.readSessionRecord(sessionId);
  }

  readSessionSnapshot(sessionId: string): SessionRecordSnapshot | null {
    const session = this.readSession(sessionId);
    return session ? sessionRevisions.snapshot(session) : null;
  }

  /** The stored session record, as the other stores read it. */
  readSessionRecord(sessionId: string): SessionRecord | null {
    const location = this.findSessionLocation(sessionId);
    if (!location) return null;
    if (this.alignedTitles.get(location.project.projectId) === path.dirname(location.sessionPath)) {
      const session = this.host.io.readJson(path.join(location.sessionPath, 'session.json'), SessionRecordSchema);
      return session ? this.normalizeSessionRecord(session, location.sessionPath) : null;
    }
    return this.reconcileTitles(location.project).find((session) => session.sessionId === sessionId) ?? null;
  }

  updateSession(sessionId: string, patch: Partial<SessionRecord>): SessionRecord | null {
    const location = this.findSessionLocation(sessionId);
    if (!location) return null;

    const existing = this.host.io.readJson(path.join(location.sessionPath, 'session.json'), SessionRecordSchema);
    if (!existing) return null;

    const nextSession: SessionRecord = {
      ...this.normalizeSessionRecord(existing, location.sessionPath),
      ...patch,
      sessionId: existing.sessionId,
      projectId: existing.projectId,
      sessionPath: location.sessionPath,
      updatedAt: nowMs(),
    };

    // A manual effort belongs to the Agent whose configuration is being followed.
    if (
      patch.modelOverride === null ||
      (!nextSession.modelOverride && !patch.turnControls && nextSession.agentId !== existing.agentId)
    ) {
      delete nextSession.turnControls;
    }
    if (patch.title !== undefined) this.alignedTitles.delete(existing.projectId);
    this.host.io.writeJsonAtomic(path.join(location.sessionPath, 'session.json'), nextSession);
    this.host.projects.touchProject(existing.projectId, nextSession.sessionId, nextSession.updatedAt);
    sessionRevisions.written(nextSession);
    return nextSession;
  }

  listRuns(sessionId: string): RunSummary[] {
    const location = this.findSessionLocation(sessionId);
    if (!location) return [];

    const runsRoot = path.join(location.sessionPath, 'runs');
    if (!fs.existsSync(runsRoot)) {
      return [];
    }

    return fs
      .readdirSync(runsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => this.readPersistedRun(sessionId, entry.name))
      .filter((run): run is PersistedRunRecord => run !== null)
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((run) => toRunSummary(run));
  }

  getLatestRun(sessionId: string): RunSummary | null {
    return this.listRuns(sessionId)[0] ?? null;
  }

  getCasePath(caseId: string): string {
    const location = this.findSessionLocation(caseId);
    if (!location) {
      throw new Error(`Session not found for case lookup: ${caseId}`);
    }
    return location.sessionPath;
  }

  getRunPath(caseId: string, runId: string): string {
    const location = this.findSessionLocation(caseId);
    if (!location) {
      throw new Error(`Session not found for run lookup: ${caseId}`);
    }
    if (!isSafeRunId(runId)) {
      throw new Error(`Invalid runId: ${runId}`);
    }
    const runsRoot = path.resolve(location.sessionPath, 'runs');
    const runPath = path.resolve(runsRoot, runId);
    const relative = path.relative(runsRoot, runPath);
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`runId escaped runs directory: ${runId}`);
    }
    return runPath;
  }

  async createCase(input: {
    caseId?: string;
    projectId?: string;
    userGoal: string;
    symptomSummary: string;
  }): Promise<string> {
    const projectId = input.projectId || this.host.projects.getCurrentProjectId();
    if (!projectId) {
      throw new Error('Project is required before creating a session.');
    }

    if (input.caseId) {
      const existingSession = this.readSessionRecord(input.caseId);
      if (existingSession) {
        return existingSession.sessionId;
      }
    }

    const session = this.createSession(
      projectId,
      input.userGoal || input.symptomSummary,
      input.userGoal || input.symptomSummary,
    );
    return session.sessionId;
  }

  async readCase(caseId: string): Promise<Record<string, unknown> | null> {
    const session = this.readSessionRecord(caseId);
    if (!session) return null;

    return {
      case_id: session.sessionId,
      project_id: session.projectId,
      title: session.title,
      user_goal: session.goal,
      current_run: session.lastRunId ?? null,
      created_at: new Date(session.createdAt).toISOString(),
      updated_at: new Date(session.updatedAt).toISOString(),
    };
  }

  async updateCase(caseId: string, data: Record<string, unknown>): Promise<void> {
    const title =
      typeof data.title === 'string'
        ? data.title
        : typeof data.symptom_summary === 'string'
          ? data.symptom_summary
          : undefined;
    const goal = typeof data.user_goal === 'string' ? data.user_goal : undefined;
    const lastRunId = typeof data.current_run === 'string' ? data.current_run : undefined;

    this.updateSession(caseId, {
      title,
      goal,
      lastRunId,
    });
  }

  async createRun(input: {
    caseId: string;
    runId?: string;
    sessionId?: string;
    turnId?: string;
    capturePaths: string[];
    profileId: string;
    completionContract?: 'final-answer' | 'investigation-report';
    investigationMission?: MissionKind | null;
    goal?: string;
    captures?: CaptureDescriptor[];
    backend?: 'local' | 'remote';
    status?: PersistedRunRecord['status'];
  }): Promise<{ runId: string; sessionId: string }> {
    const sessionId = input.sessionId || input.caseId;
    const session = this.readSessionRecord(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const runId = input.runId || generateRunId();
    const runPath = this.getRunPath(sessionId, runId);
    this.host.io.ensureDir(runPath);
    this.host.io.ensureDir(path.join(runPath, 'artifacts'));
    this.host.io.ensureDir(path.join(runPath, 'notes'));
    this.host.io.ensureDir(path.join(runPath, 'reports'));
    this.host.io.ensureDir(path.join(runPath, 'logs'));
    this.host.io.ensureDir(path.join(runPath, 'screenshots'));
    this.host.io.ensureDir(path.join(runPath, 'checkpoints'));

    const captures = input.captures
      ? input.captures
      : input.capturePaths.map((filePath, index) => ({
          id: `cap-${index}`,
          filePath,
          role: index === 0 ? ('primary' as const) : ('reference' as const),
          backendHint: 'local' as const,
          status: 'pending' as const,
        }));

    const backend =
      input.backend || (captures.some((capture) => capture.backendHint === 'remote') ? 'remote' : 'local');
    const startedAt = nowMs();
    const persistedRun = toPersistedRun({
      runId,
      turnId: input.turnId,
      projectId: session.projectId,
      sessionId,
      caseId: sessionId,
      profileId: input.profileId,
      completionContract: input.completionContract,
      investigationMission: input.investigationMission,
      goal: input.goal || session.goal,
      captures,
      startedAt,
      status: input.status || 'queued',
      backend,
      createdAt: startedAt,
      updatedAt: startedAt,
      runtime: {
        backend,
        entry_mode: 'cli',
        context_id: null,
        runtime_owner: null,
        session_id: sessionId,
      },
    });

    persistRunFiles(this.host.io, runPath, persistedRun);

    this.updateSession(sessionId, {
      goal: persistedRun.goal,
      lastRunId: runId,
    });
    this.host.projects.touchProject(session.projectId, sessionId);
    this.host.projects.setCurrentProjectId(session.projectId);
    this.host.projects.setCurrentSessionId(sessionId);

    return { runId, sessionId };
  }

  async readRun(caseId: string, runId: string): Promise<Record<string, unknown> | null> {
    const run = this.readPersistedRun(caseId, runId);
    return run ? (run as unknown as Record<string, unknown>) : null;
  }

  async updateRun(caseId: string, runId: string, data: Record<string, unknown>): Promise<void> {
    const existing = this.readPersistedRun(caseId, runId);
    if (!existing) {
      return;
    }

    const allowedTopLevel = new Set([
      'status',
      'stopReason',
      'runtime',
      'endedAt',
      'updatedAt',
      'finishedAt',
      'stoppedAt',
      'goal',
      'captures',
      'reportPaths',
      'backend',
      'diagnostics',
      'turnId',
    ]);
    const sanitizedPatch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      if (!allowedTopLevel.has(key)) continue;
      sanitizedPatch[key] = value;
    }

    if (existing.kind === 'conversation' && 'captures' in sanitizedPatch) {
      const nextCaptures = sanitizedPatch.captures;
      if (!Array.isArray(nextCaptures) || nextCaptures.length > 0) {
        throw new AppError('CONVERSATION_RUN_CAPTURES_FORBIDDEN', 'conversation runs cannot persist captures.');
      }
    }

    const merged = this.host.io.deepMerge(
      existing as unknown as Record<string, unknown>,
      sanitizedPatch,
    ) as unknown as PersistedRunRecord;
    // deepMerge applies the patch unchecked, so the merged runtime is not known to be an object.
    const mergedRuntime: unknown = merged.runtime;
    const runtimePatch = mergedRuntime && typeof mergedRuntime === 'object' ? { ...mergedRuntime } : {};
    merged.runtime = {
      ...existing.runtime,
      ...runtimePatch,
    };
    const identity =
      existing.kind === 'mission'
        ? { kind: existing.kind, profileId: existing.profileId, mission: existing.mission }
        : { kind: existing.kind, profileId: existing.profileId };
    Object.assign(merged, identity);
    if (existing.kind !== 'mission') {
      delete (merged as { mission?: unknown }).mission;
    }
    merged.updatedAt = nowMs();

    persistRunFiles(this.host.io, this.getRunPath(merged.sessionId, merged.runId), merged);
    this.updateSession(caseId, {
      lastRunId: runId,
    });
  }

  getSessionAttachmentsDir(sessionId: string): string {
    const location = this.findSessionLocation(sessionId);
    if (!location) {
      throw new Error(`Session not found for attachments: ${sessionId}`);
    }
    const attachmentsDir = path.join(location.sessionPath, 'attachments');
    this.host.io.ensureDir(attachmentsDir);
    return attachmentsDir;
  }

  /** Where the session's artifacts live; it may not exist before the first artifact is written. */
  getSessionArtifactsDir(sessionId: string): string {
    const location = this.findSessionLocation(sessionId);
    if (!location) {
      throw new Error(`Session not found for artifacts: ${sessionId}`);
    }
    return path.join(location.sessionPath, SESSION_ARTIFACT_ROOT_DIR);
  }

  getSessionAttachmentsManifestPath(sessionId: string): string {
    const location = this.findSessionLocation(sessionId);
    if (!location) {
      throw new Error(`Session not found for attachment manifest: ${sessionId}`);
    }
    return path.join(location.sessionPath, 'attachments.json');
  }

  writeRunFiles(run: PersistedRunRecord): void {
    persistRunFiles(this.host.io, this.getRunPath(run.sessionId, run.runId), run);
  }

  /**
   * The project a session belongs to and its directory. Every streaming commit asks, so the project a session was
   * found under is kept in memory: a later lookup checks only that project's directory and reads no registry. The
   * entry goes when the session's `session.json` is no longer there (removed or moved), when the session is removed,
   * and all entries go whenever the registry is written (`forgetSessionLocations`: projects created, renamed or removed,
   * sessions created or touched). A miss reads the registry under its lock as before. Not finding a session is not
   * kept.
   */
  findSessionLocation(sessionId: string): { project: ProjectRecord; sessionPath: string } | null {
    const known = this.sessionProjects.get(sessionId);
    if (known) {
      const sessionPath = path.join(this.host.projects.ensureProjectSessionsRoot(known), sessionId);
      if (fs.existsSync(path.join(sessionPath, 'session.json'))) return { project: known, sessionPath };
      this.sessionProjects.delete(sessionId);
    }
    for (const project of this.host.projects.listProjects()) {
      const sessionPath = path.join(this.host.projects.ensureProjectSessionsRoot(project), sessionId);
      if (fs.existsSync(path.join(sessionPath, 'session.json'))) {
        this.sessionProjects.set(sessionId, project);
        return { project, sessionPath };
      }
    }
    return null;
  }

  /** Called whenever the project registry is written or moves; the next lookup of each session reads it again. */
  forgetSessionLocations(): void {
    this.sessionProjects.clear();
  }

  normalizeSessionRecord(session: SessionRecord, sessionPath?: string): SessionRecord {
    const resolvedSessionPath =
      sessionPath || this.findSessionLocation(session.sessionId)?.sessionPath || session.sessionPath;
    return {
      ...session,
      sessionPath: resolvedSessionPath || '',
    };
  }

  readPersistedRun(sessionId: string, runId: string): PersistedRunRecord | null {
    const location = this.findSessionLocation(sessionId);
    if (!location) return null;
    return loadPersistedRun(this.host.io, this.getRunPath(sessionId, runId), sessionId, runId);
  }

  private normalizeSessionTitle(projectId: string, title?: string): string {
    const normalized = title?.trim();
    if (normalized) {
      return normalized.slice(0, 80);
    }

    const nextIndex = this.getNextDefaultSessionIndex(projectId);
    return `new session ${nextIndex}`;
  }

  private getNextDefaultSessionIndex(projectId: string): number {
    const sessions = this.listSessions(projectId);
    const defaultTitlePattern = /^new session (\d+)$/i;
    const usedIndexes = sessions
      .map((session) => {
        const match = session.title.trim().match(defaultTitlePattern);
        return match ? Number.parseInt(match[1], 10) : null;
      })
      .filter((value): value is number => value !== null && Number.isInteger(value) && value >= 0);

    if (usedIndexes.length === 0) {
      return 0;
    }

    return Math.max(...usedIndexes) + 1;
  }
}
