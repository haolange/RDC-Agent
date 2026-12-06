import { sessionRecordStore } from '../sessions/store/sessionStores';
import { debuggerLlmService } from '../agent-runtime/context/DebuggerLlmService';
import type { RunContextUsageReadResult, RunContextUsageRequest } from '@shared/types/session';
import type { UsageReport, UsageReportRequest } from '@shared/types/usageReport';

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
