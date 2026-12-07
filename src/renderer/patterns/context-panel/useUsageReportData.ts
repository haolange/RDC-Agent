import { useState } from 'react';
import { useElectronApi } from '../../hooks/useElectronApi';
import { errorDetail } from '../../lib/errorDetail';
import { useAsyncValue } from '../../lib/useAsyncValue';
import { readUsageReport } from '../../services/usageReport';
import { useSessionStore } from '../../stores/sessionStore';
import type { UsageReport } from '@shared/types/usageReport';

export type UsageReportState =
  { status: 'loading' } | { status: 'ready'; report: UsageReport | null } | { status: 'failed'; detail: string };

/**
 * The session's usage report while `enabled`, read again whenever its conversation records another call; the report
 * already shown stays until the newer one arrives, so an open page does not flash back to loading on every call.
 */
export function useUsageReportData(sessionId: string, enabled = true): UsageReportState {
  const api = useElectronApi();
  const revision = useSessionStore((state) => state.lastKnownUsage?.snapshotAt ?? 0);
  const value = useAsyncValue(enabled ? `${sessionId}|${revision}` : null, () => readUsageReport(api, sessionId));
  const [shown, setShown] = useState<{ sessionId: string; report: UsageReport | null } | null>(null);
  if (value.status === 'ready' && shown?.report !== value.value) setShown({ sessionId, report: value.value });
  if (value.status === 'error') return { status: 'failed', detail: errorDetail(value.error) };
  if (shown?.sessionId === sessionId) return { status: 'ready', report: shown.report };
  return { status: 'loading' };
}
