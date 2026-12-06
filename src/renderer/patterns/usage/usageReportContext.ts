import { createContext, useContext } from 'react';

export const UsageReportContext = createContext<((sessionId: string) => void) | null>(null);

/** Opens a session's usage report in the workbench; outside it there is none, and nothing offers to open one. */
export const useUsageReport = () => useContext(UsageReportContext);
