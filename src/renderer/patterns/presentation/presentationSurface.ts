import { createContext, useContext, type ReactNode } from 'react';
import type { SurfaceActionView } from '@shared/types/surface';

/**
 * How a surface is shown. `page`: the reading page, with each component's actions (copy as image) and tabs and
 * collapsibles to switch. `print`: the same document laid out whole, every tab and collapsible open, no actions.
 * `card`: a chat card's highlights, image pairs as thumbnails and charts without their data table. `live`: an interface
 * worked with in place rather than read as a document (an answer's interface, the usage report), tabs and collapsibles
 * to switch and actions that run, but no per-component copy.
 */
export type PresentationMode = 'page' | 'print' | 'card' | 'live';

/** One action of an actions component: its label and the action main resolved. */
export interface SurfaceActionItem {
  label: string;
  action: SurfaceActionView;
}

/** Where components are drawn. Images resolve through the session that owns them. */
export interface PresentationSurface {
  identity?: string;
  pageTitle?: string;
  sessionId: string;
  mode: PresentationMode;
  /**
   * Draws a text component's Markdown, its placeholders already filled. The owner supplies it, so components stay free
   * of the Markdown stack that itself renders result cards; a surface that never holds text (a card) has none.
   */
  renderText?: (markdown: string) => ReactNode;
  /**
   * Draws a component of the owner's own domain, one the presentation layer does not know (an investigation's claim or
   * pass graph); the frame around it stays the presentation layer's. A surface that holds none has none.
   */
  renderBlock?: (view: { type: string }) => ReactNode;
  /** Draws a callout's verification level, a level of the owner's domain. */
  renderVerification?: (level: string) => ReactNode;
  /** Draws one action as a button that runs it; a surface that cannot act (a print) has none and shows no actions. */
  renderAction?: (item: SurfaceActionItem) => ReactNode;
}

export const PresentationSurfaceContext = createContext<PresentationSurface | null>(null);

export function usePresentationSurface(): PresentationSurface {
  const surface = useContext(PresentationSurfaceContext);
  if (!surface) throw new Error('Presentation components render inside a PresentationSurfaceContext');
  return surface;
}
