import { createContext, useContext, type ReactNode } from 'react';

/** Where blocks are drawn. Images resolve through the session that owns them. */
export interface PresentationSurface {
  sessionId: string;
  /** Per-block actions (copy as image); only the reading page offers them, never a card or a print. */
  actions: boolean;
  /** A chat card's lead: image pairs as small thumbnails, charts without their data table. */
  compact: boolean;
  /**
   * Draws a text block's Markdown. The owner supplies it, so blocks stay free of the Markdown stack that itself renders
   * result cards; a surface that never holds text (a card's lead) has none.
   */
  renderText?: (markdown: string) => ReactNode;
}

export const PresentationSurfaceContext = createContext<PresentationSurface | null>(null);

export function usePresentationSurface(): PresentationSurface {
  const surface = useContext(PresentationSurfaceContext);
  if (!surface) throw new Error('Presentation blocks render inside a PresentationSurfaceContext');
  return surface;
}
