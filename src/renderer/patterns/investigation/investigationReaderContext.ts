import { createContext, useContext } from 'react';
import type { InvestigationArtifactRow } from '@shared/types/trace';

export interface InvestigationReaderRequest {
  sessionId: string;
  artifactId: string;
  contentHash: string;
  /** What the opener already knows, so the header reads right while the record loads. */
  known?: Partial<Pick<InvestigationArtifactRow, 'title' | 'kind' | 'status' | 'degraded' | 'createdAt'>>;
  /** The page a report opens on; its review unless the opener asked for its visual report. */
  page?: 'review' | 'visual';
  /**
   * Finds the opener's successor when a refresh replaced it while the record was open (a remounted transcript row, a
   * redrawn right rail), so focus returns to the same place.
   */
  refocusSelector: string;
}

export const InvestigationReaderContext = createContext<((request: InvestigationReaderRequest) => void) | null>(null);

/** Opens an investigation record in the workbench's reader; outside the workbench there is none and links stay text. */
export const useInvestigationReader = () => useContext(InvestigationReaderContext);
