import { createContext, useContext } from 'react';
import type { VisualReportView } from '@shared/types/investigationVisualReport';

/**
 * Prints one visual report to a PDF where the person chooses; null when they cancelled. Only the desktop workbench
 * provides it: printing is a desktop window's capability.
 */
export type VisualReportPrint = (sessionId: string, view: VisualReportView) => Promise<{ path: string } | null>;

export const VisualReportPrintContext = createContext<VisualReportPrint | null>(null);

export const useVisualReportPrint = () => useContext(VisualReportPrintContext);
