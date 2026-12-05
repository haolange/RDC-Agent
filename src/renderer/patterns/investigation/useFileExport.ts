import { useState } from 'react';
import { useElectronApi } from '../../hooks/useElectronApi';
import type { InvestigationReadRequest } from '@shared/types/renderdocInvestigation';

type ExportState =
  | { key: string; status: 'busy' }
  | { key: string; status: 'exported'; path: string }
  | { key: string; status: 'failed'; reason: unknown };

/** Writes one file where the person chose; null when they cancelled the save dialog. */
export type FileExportRun = () => Promise<{ path: string } | null>;

/**
 * One export of one record version, keyed by that version. Main asks where to save; the outcome belongs to the version
 * that asked, so it disappears when the reader moves to another record, and a late answer for an earlier one is
 * dropped. Unavailable (no control shows) when `run` is null.
 */
export function useFileExport(key: string | null, run: FileExportRun | null) {
  const api = useElectronApi();
  const [state, setState] = useState<ExportState | null>(null);
  const current = state && state.key === key ? state : null;

  const start = async () => {
    if (!run || !key || current?.status === 'busy') return;
    setState({ key, status: 'busy' });
    const settle = (next: ExportState | null) => setState((previous) => (previous?.key === key ? next : previous));
    try {
      const result = await run();
      settle(result ? { key, status: 'exported', path: result.path } : null);
    } catch (reason) {
      settle({ key, status: 'failed', reason });
    }
  };

  return {
    available: Boolean(run && key),
    busy: current?.status === 'busy',
    exportedPath: current?.status === 'exported' ? current.path : null,
    failure: current?.status === 'failed' ? current.reason : undefined,
    run: start,
    reveal: (path: string) => void api?.appShell.openPath(path),
  };
}

export type FileExport = ReturnType<typeof useFileExport>;

/** The technical report export of one report version, as a zip main writes where the person chooses. */
export function useDeveloperReportExport(request: InvestigationReadRequest | null): FileExport {
  const api = useElectronApi();
  return useFileExport(
    request ? [request.sessionId, request.artifactId, request.expectedHash].join('|') : null,
    api && request ? () => api.investigation.exportDeveloperReport(request) : null,
  );
}
