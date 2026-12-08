import { createSessionTaskStore } from '../agent-runtime/tasks/sessionTaskStore';
import { TaskRegistry } from '../agent-runtime/tasks/TaskRegistry';
import { rdcSessionService } from '../rdc/RdcSessionService';
import { listSessionArtifactSources } from '../reports/SessionArtifactSource';
import { projectWorkspaceStore } from '../sessions/store/sessionStores';
import { requestSnapshotStore } from '../agent-runtime/prompt';
import { mapRightRailInvestigationArtifacts } from './rightRailInvestigationArtifacts';
import { collectSessionTaskContextResources } from './rightRailTaskContextResources';
import {
  buildRdcContext,
  buildTaskContext,
  mapRightRailOutputs,
  mapRightRailTasks,
} from './rightRailProjectionMappers';
import type { RightPanelViewModel } from '@shared/types/trace';
import type { RunSummary, SessionRecord } from '@shared/types/session';
import type { ConversationMessage } from '@shared/types/conversation';

export class RightRailProjectionService {
  private readonly reconciledSessions = new Set<string>();

  /** Builds from the sources the caller already read; only rail-specific stores are read here. */
  async build(input: {
    session: SessionRecord;
    branchId: string;
    runs: RunSummary[];
    conversations: ConversationMessage[];
  }): Promise<RightPanelViewModel> {
    const { session } = input;
    const sessionId = session.sessionId;
    const taskRegistry = new TaskRegistry(createSessionTaskStore(sessionId));
    const readTasks = async () => {
      if (!this.reconciledSessions.has(sessionId)) {
        await taskRegistry.reconcileInterruptedExecutions();
        this.reconciledSessions.add(sessionId);
      }
      return taskRegistry.readConsistentSnapshot();
    };
    const [sources, taskSnapshot, promptSegments, artifacts] = await Promise.all([
      listSessionArtifactSources(sessionId),
      readTasks(),
      Promise.resolve()
        .then(() => requestSnapshotStore.listPromptSegments(sessionId))
        .catch(() => []),
      Promise.resolve().then(() => mapRightRailInvestigationArtifacts(sessionId)),
    ]);
    const project = projectWorkspaceStore.getProjectById(session.projectId);
    const openedCapture = rdcSessionService.snapshotOpenedCaptureForSession({
      projectId: session.projectId,
      sessionId,
    });
    const contextSnapshot = rdcSessionService.snapshotContextForSession({ projectId: session.projectId, sessionId });
    const tasks = mapRightRailTasks(sessionId, input.branchId, taskSnapshot.tasks, taskSnapshot.executions);
    const outputs = mapRightRailOutputs({
      sessionId,
      branchId: input.branchId,
      sources,
      runs: input.runs,
    });
    const taskResources = collectSessionTaskContextResources({
      messages: input.conversations,
      promptSegments,
      projectRoot: project?.rootPath,
    });
    const task = buildTaskContext({
      session,
      project,
      runs: input.runs,
      attachments: sources,
      resources: taskResources,
    });
    // Projection consumes the last committed scan; it must not enqueue a new
    // full capture hash for every trace update. Opening and plan approval
    // independently verify the selected input's current identity.
    const projectInputs = project?.inputs ?? [];
    const rdc = buildRdcContext({
      openedCapture,
      contextSnapshot,
      availableCaptures: projectInputs.map((capture) => ({
        inputId: capture.inputId,
        fileName: capture.fileName,
        filePath: capture.filePath,
        sizeBytes: capture.size,
      })),
    });
    return {
      tasks,
      artifacts,
      outputs,
      context: { task, rdc },
    };
  }
}

export const rightRailProjectionService = new RightRailProjectionService();
