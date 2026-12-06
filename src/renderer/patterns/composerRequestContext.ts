import { createContext, useContext, useState } from 'react';

/** How a request the Composer sent on a surface's behalf ended; only a refusal or an unknown outcome needs words. */
export interface ComposerSendOutcome {
  status: 'accepted' | 'rejected' | 'cancelled' | 'unknown';
  error?: string;
}

/** The workbench Composer as a surface asks through it: a card's request, a surface's ask action. */
export interface ComposerRequest {
  /** A turn is starting or running; nothing can be sent until it ends. */
  busy: boolean;
  /**
   * The selected Agent is a Mission profile, which plans an investigation rather than writing records for an existing
   * one; a request for a new record waits for General.
   */
  missionProfile: boolean;
  /**
   * Sends `prompt` as the person's next message in `sessionId`, with the session's committed Agent; the Composer's
   * own draft stays. Resolves undefined when nothing was sent because the Composer turned busy in between.
   */
  send: (sessionId: string, prompt: string) => Promise<ComposerSendOutcome | undefined>;
}

export const ComposerRequestContext = createContext<ComposerRequest | null>(null);

/** The workbench's Composer; elsewhere (the document reader, a print) there is none. */
export const useComposerRequest = () => useContext(ComposerRequestContext);

type SendState = { status: 'sending' } | { status: 'failed'; reason: unknown } | null;

const failureOf = (outcome: ComposerSendOutcome | undefined): SendState =>
  outcome && (outcome.status === 'rejected' || outcome.status === 'unknown')
    ? { status: 'failed', reason: outcome.error || outcome.status }
    : null;

/**
 * One prompt a surface sends through the Composer, and how that went: `sending` until main answers, then a failure
 * only when the request was refused or its outcome is unknown. Absent (`request` null) outside the workbench.
 */
export function useComposerPrompt(sessionId: string) {
  const request = useComposerRequest();
  const [state, setState] = useState<SendState>(null);
  const send = async (prompt: string) => {
    if (!request || request.busy || state?.status === 'sending') return;
    setState({ status: 'sending' });
    try {
      setState(failureOf(await request.send(sessionId, prompt)));
    } catch (reason) {
      setState({ status: 'failed', reason });
    }
  };
  return {
    request,
    sending: state?.status === 'sending',
    failure: state?.status === 'failed' ? state.reason : undefined,
    send,
  };
}
