import { createContext, useContext } from 'react';

export interface DocumentRequest {
  sessionId: string;
  /** The reference as the link wrote it, relative to the project root. */
  path: string;
  /** The control that asked, which takes focus back when the reader closes. */
  trigger: HTMLElement;
}

export const DocumentReaderContext = createContext<((request: DocumentRequest) => void) | null>(null);

/** Opens a project document in the workbench's reader; outside the workbench there is none and links stay text. */
export const useDocumentReader = () => useContext(DocumentReaderContext);
