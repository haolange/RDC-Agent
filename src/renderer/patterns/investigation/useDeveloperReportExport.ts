import { useState } from 'react';
import { useElectronApi } from '../../hooks/useElectronApi';
import type { InvestigationReadRequest } from '@shared/types/renderdocInvestigation';

type ExportState =
  | { key: string; status: 'busy' }
  | { key: string; status: 'exported'; path: string }
  | { key: string; status: 'failed'; reason: unknown };

/**
 * The technical report export of one report version. Main asks where to save; the outcome belongs to the version that
 * asked, so it disappears when the reader moves to another record, and a late answer for an earlier one is dropped.
 */
export function useDeveloperReportExport(request: InvestigationReadRequest | null) {
  const api = useElectronApi();
  const key = request ? [request.sessionId, request.artifactId, request.expectedHash].join('|') : null;
  const [state, setState] = useState<ExportState | null>(null);
  const current = state && state.key === key ? state : null;

  const run = async () => {
    if (!api || !request || !key || current?.status === 'busy') return;
    setState({ key, status: 'busy' });
    const settle = (next: ExportState | null) => setState((previous) => (previous?.key === key ? next : previous));
    try {
      const result = await api.investigation.exportDeveloperReport(request);
      settle(result ? { key, status: 'exported', path: result.path } : null);
    } catch (reason) {
      settle({ key, status: 'failed', reason });
    }
  };

  return {
    available: Boolean(api && request),
    busy: current?.status === 'busy',
    exportedPath: current?.status === 'exported' ? current.path : null,
    failure: current?.status === 'failed' ? current.reason : undefined,
    run,
    reveal: (path: string) => void api?.appShell.openPath(path),
  };
}
