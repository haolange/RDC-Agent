import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { liveFocusTarget } from '../../lib/liveFocusTarget';
import { useProjectStore } from '../../stores/projectStore';
import { UsageReportContext } from './usageReportContext';
import { UsageReportSheet } from './UsageReportSheet';

/**
 * The workbench's usage report, whichever control opened it: the context breakdown's button or an action in an
 * answer. Switching sessions closes it; on close focus returns to the Composer's usage indicator, the control that
 * stays put while the breakdown that opened the report is gone.
 */
export function UsageReportHost({ children }: { children: ReactNode }) {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const currentSessionId = useProjectStore((state) => state.currentSessionId);
  const show = useCallback((next: string) => {
    setSessionId(next);
    setOpen(true);
  }, []);
  const close = useCallback(() => setOpen(false), []);
  const drop = useCallback(() => setSessionId(null), []);
  useEffect(() => {
    if (sessionId !== null && sessionId !== currentSessionId) close();
  }, [close, currentSessionId, sessionId]);
  const fallbackFocusRef = useMemo(() => liveFocusTarget('[data-testid="composer-usage-indicator"]'), []);
  return (
    <UsageReportContext.Provider value={show}>
      {children}
      {sessionId !== null ? (
        <UsageReportSheet
          key={sessionId}
          open={open}
          sessionId={sessionId}
          onClose={close}
          onExited={drop}
          fallbackFocusRef={fallbackFocusRef}
        />
      ) : null}
    </UsageReportContext.Provider>
  );
}
