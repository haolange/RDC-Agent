import { createContext, useContext } from 'react';

/** How a request the Composer sent on the card's behalf ended; only a refusal or an unknown outcome needs words. */
export interface VisualReportSendOutcome {
  status: 'accepted' | 'rejected' | 'cancelled' | 'unknown';
  error?: string;
}

export interface VisualReportRequest {
  /**
   * Why the request cannot go now: a turn is starting or running, or the selected Agent is a Mission profile, which
   * plans an investigation rather than writing records for an existing one. Null when it can.
   */
  unavailable: 'busy' | 'planning' | null;
  /**
   * Sends `prompt` as the person's next message in `sessionId`, with the session's committed Agent; the Composer's
   * own draft stays. Resolves undefined when nothing was sent because the Composer turned busy in between.
   */
  send: (sessionId: string, prompt: string) => Promise<VisualReportSendOutcome | undefined>;
}

export const VisualReportRequestContext = createContext<VisualReportRequest | null>(null);

/** The workbench's way to ask the current Agent for a visual report; elsewhere (the document reader) there is none. */
export const useVisualReportRequest = () => useContext(VisualReportRequestContext);

/** A Markdown link label with the characters that would end or escape it written literally. */
const escapeLinkLabel = (label: string) => label.replace(/[\\[\]]/g, (character) => `\\${character}`);

/** The report as a Markdown link inside the fixed request, so the Agent reads the exact version the card showed. */
export const reportLinkMarkdown = (title: string, href: string) => `[${escapeLinkLabel(title)}](${href})`;
