import { sessionRecordStore } from '../sessions/store/sessionStores';
import { debuggerLlmService } from '../agent-runtime/context/DebuggerLlmService';
import { readContextComposition, readContextNodeText } from '../agent-runtime/context/contextCompositionReader';
import type { RunContextUsageReadResult, RunContextUsageRequest } from '@shared/types/session';
import type { UsageReport, UsageReportRequest } from '@shared/types/usageReport';
import type {
  ContextComposition,
  ContextCompositionRequest,
  ContextNodeTextPage,
  ContextNodeTextRequest,
} from '@shared/types/contextComposition';

export function readRunContextUsage(request: RunContextUsageRequest): RunContextUsageReadResult {
  if (!sessionRecordStore.readSession(request.sessionId)) {
    return { usage: null, stale: false };
  }
  return debuggerLlmService.getSessionContextUsage(request);
}

/** A session's usage report; only a session the store holds has a ledger to fold. */
export function readUsageReport(request: UsageReportRequest): UsageReport | null {
  if (!sessionRecordStore.readSession(request.sessionId)) return null;
  return debuggerLlmService.getUsageReport(request.sessionId);
}

/** What one of a session's requests carried; only a session the store holds owns request snapshots. */
export function readSessionContextComposition(request: ContextCompositionRequest): ContextComposition | null {
  if (!sessionRecordStore.readSession(request.sessionId)) return null;
  return readContextComposition(request.sessionId, request.request);
}

/** One page of a composition row's full text, under the same session gate. */
export function readSessionContextNodeText(request: ContextNodeTextRequest): ContextNodeTextPage | null {
  if (!sessionRecordStore.readSession(request.sessionId)) return null;
  return readContextNodeText(request.sessionId, request.request, request.nodeId, request.offset);
}
