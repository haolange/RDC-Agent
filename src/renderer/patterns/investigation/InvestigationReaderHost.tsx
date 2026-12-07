import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { liveFocusTarget } from '../../lib/liveFocusTarget';
import { useProjectStore } from '../../stores/projectStore';
import { InvestigationReaderContext, type InvestigationReaderRequest } from './investigationReaderContext';
import { InvestigationReaderSheet } from './InvestigationReaderSheet';

/**
 * One reader for investigation records, whichever control opened one: a right-rail row, a record link in an answer or
 * a result card. Opening another record replaces the one shown; switching sessions closes it. On close focus returns
 * to the opener, or to its successor when a refresh replaced it while the record was open.
 */
export function InvestigationReaderHost({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<InvestigationReaderRequest | null>(null);
  const [readerOpen, setReaderOpen] = useState(false);
  const currentSessionId = useProjectStore((state) => state.currentSessionId);
  const open = useCallback((next: InvestigationReaderRequest) => {
    setRequest(next);
    setReaderOpen(true);
  }, []);
  const close = useCallback(() => setReaderOpen(false), []);
  const drop = useCallback(() => setRequest(null), []);
  useEffect(() => {
    if (request && request.sessionId !== currentSessionId) close();
  }, [close, currentSessionId, request]);
  const refocusSelector = request?.refocusSelector;
  // One target per opened record: a fresh ref each render would re-arm the sheet's focus effect on every refresh.
  const fallbackFocusRef = useMemo(
    () => (refocusSelector === undefined ? undefined : liveFocusTarget(refocusSelector)),
    [refocusSelector],
  );
  return (
    <InvestigationReaderContext.Provider value={open}>
      {children}
      {request ? (
        <InvestigationReaderSheet
          key={`${request.sessionId}|${request.artifactId}|${request.contentHash}|${request.page ?? 'review'}`}
          open={readerOpen}
          request={request}
          onClose={close}
          onExited={drop}
          fallbackFocusRef={fallbackFocusRef}
        />
      ) : null}
    </InvestigationReaderContext.Provider>
  );
}
