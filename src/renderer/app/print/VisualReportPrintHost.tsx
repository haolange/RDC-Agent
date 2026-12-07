import { useCallback, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../../i18n';
import { useDesktopShell } from '../../hooks/useDesktopShell';
import { useElectronApi } from '../../hooks/useElectronApi';
import { resolveTheme } from '../../lib/resolvedTheme';
import { useAppSettingsStore } from '../../stores/appSettingsStore';
import { Spinner } from '../../ui/Spinner';
import { VisualReportDocument } from '../../patterns/investigation/VisualReportDocument';
import {
  VisualReportPrintContext,
  type VisualReportPrint,
} from '../../patterns/investigation/visualReportPrintContext';
import { useVisualReportSurface } from '../../patterns/investigation/visualReportSurface';
import { PresentationSurfaceContext } from '../../patterns/presentation/presentationSurface';
import { applyChromeTheme } from '../theme/applyChromeTheme';
import { settlePrintSurface } from './printSurface';
import type { VisualReportView } from '@shared/types/investigationVisualReport';
import './print.css';

interface PrintJob {
  sessionId: string;
  view: VisualReportView;
}

/** The window's own theme again, from the settings as they are now. */
function restoreTheme(): void {
  const { settings, systemTheme } = useAppSettingsStore.getState();
  applyChromeTheme(settings.appearance, resolveTheme(settings.appearance.theme, systemTheme));
}

/**
 * Prints visual reports for the desktop workbench. A print lays the report out once more at the page's width, off
 * screen, switches the window to the light theme behind an "exporting" overlay, waits until fonts, images and diagrams
 * have settled and asks main to print that page; the theme and layout return however it ends. Print styles show only
 * the surface. Browser QA has no print, and gets no provider.
 */
export function VisualReportPrintHost({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const api = useElectronApi();
  const desktop = useDesktopShell();
  const [job, setJob] = useState<PrintJob | null>(null);
  const active = useRef(false);
  const mounted = useRef<((surface: HTMLElement) => void) | null>(null);
  const surfaceRef = useCallback((element: HTMLDivElement | null) => {
    if (element) mounted.current?.(element);
  }, []);

  const print = useCallback<VisualReportPrint>(
    async (sessionId, view) => {
      if (!api) throw new Error('Printing needs the desktop window');
      if (active.current) throw new Error('Another visual report is printing');
      active.current = true;
      const root = document.documentElement;
      const surface = new Promise<HTMLElement>((resolve) => {
        mounted.current = resolve;
      });
      setJob({ sessionId, view });
      try {
        const element = await surface;
        root.dataset.printSurface = '';
        applyChromeTheme(useAppSettingsStore.getState().settings.appearance, 'light');
        await settlePrintSurface(element);
        return await api.investigation.exportVisualReportPdf({
          sessionId,
          artifactId: view.artifactId,
          expectedHash: view.contentHash,
        });
      } finally {
        delete root.dataset.printSurface;
        restoreTheme();
        mounted.current = null;
        active.current = false;
        setJob(null);
      }
    },
    [api],
  );

  const surface = useVisualReportSurface(job?.sessionId ?? '', 'print');

  return (
    <VisualReportPrintContext.Provider value={desktop && api ? print : null}>
      {children}
      {job
        ? createPortal(
            <>
              <div className="print-overlay" role="status" aria-live="polite">
                <Spinner size="sm" />
                <span>{t('investigationReader.visual.pdfPreparing')}</span>
              </div>
              <div ref={surfaceRef} className="print-surface" aria-hidden="true">
                <PresentationSurfaceContext.Provider value={surface}>
                  <VisualReportDocument view={job.view} />
                </PresentationSurfaceContext.Provider>
              </div>
            </>,
            document.body,
          )
        : null}
    </VisualReportPrintContext.Provider>
  );
}
