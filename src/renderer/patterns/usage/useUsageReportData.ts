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
 * The session's usage report, read again whenever its conversation records another call; the report already shown
 * stays until the newer one arrives, so an open report does not flash back to loading on every call.
 */
export function useUsageReportData(sessionId: string): UsageReportState {
  const api = useElectronApi();
  const revision = useSessionStore((state) => state.lastKnownUsage?.snapshotAt ?? 0);
  const value = useAsyncValue(`${sessionId}|${revision}`, () => readUsageReport(api, sessionId));
  const [shown, setShown] = useState<{ report: UsageReport | null } | null>(null);
  if (value.status === 'ready' && shown?.report !== value.value) setShown({ report: value.value });
  if (value.status === 'error') return { status: 'failed', detail: errorDetail(value.error) };
  if (shown) return { status: 'ready', report: shown.report };
  return { status: 'loading' };
}
