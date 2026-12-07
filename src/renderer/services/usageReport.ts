import type { ElectronAPI } from '@shared/types/electron';
import type { UsageReport } from '@shared/types/usageReport';

/** A session's usage as main folds it from the session's ledger; null when the session no longer exists. */
export async function readUsageReport(api: ElectronAPI | undefined, sessionId: string): Promise<UsageReport | null> {
  if (!api) throw new Error('workflow:getUsageReport is unavailable');
  return api.workflow.getUsageReport({ sessionId });
}
