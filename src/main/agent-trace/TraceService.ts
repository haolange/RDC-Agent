import { AppError } from '@shared/errors/appError';
import { conversationHistoryStore, sessionRecordStore } from '../sessions/store/sessionStores';
import { traceStateStore } from '../agent-runtime/orchestration/TraceStateStore';
import { rightRailProjectionService } from './RightRailProjectionService';
import type { TraceSessionResult } from '@shared/types/trace';
import type { RunSummary } from '@shared/types/session';
import type { ConversationMessage } from '@shared/types/conversation';

/**
 * The projection's revision is the newest change among its sources (trace state, runs, messages), so rebuilding
 * unchanged sources yields the same `updatedAt` instead of the build's wall-clock time.
 */
function sourceRevision(
  state: { updatedAt: string },
  runs: RunSummary[],
  conversations: ConversationMessage[],
): string {
  let newest = Date.parse(state.updatedAt);
  for (const run of runs) newest = Math.max(newest, run.finishedAt ?? run.stoppedAt ?? run.startedAt);
  for (const message of conversations) newest = Math.max(newest, message.updatedAt ?? message.createdAt);
  return new Date(newest).toISOString();
}

/**
 * The session's right-rail projection: each source is read once per build and reading never writes. The renderer pulls
 * it when a session opens and receives it again through `trace:projectionChanged` whenever a source changes.
 */
export class TraceService {
  async getSession(sessionId: string): Promise<TraceSessionResult> {
    const session = sessionRecordStore.readSession(sessionId);
    if (!session) throw new AppError('SESSION_NOT_FOUND', sessionId);
    const state = traceStateStore.read(sessionId);
    const runs = sessionRecordStore.listRuns(sessionId);
    const conversations = conversationHistoryStore.readConversationHistory(sessionId);
    const rightPanel = await rightRailProjectionService.build({
      session,
      branchId: state.activeBranchId || 'branch-main',
      runs,
      conversations,
    });
    return {
      presentation: {
        projectId: session.projectId,
        sessionId,
        rightPanel,
        updatedAt: sourceRevision(state, runs, conversations),
      },
    };
  }
}

export const traceService = new TraceService();
