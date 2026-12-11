import { useEffect, useRef, useState } from 'react';
import {
  useComposerSessionContextStore,
  type HandoffSuggestionRequest,
} from '../../stores/composerSessionContextStore';
import { useProjectStore } from '../../stores/projectStore';
import { applyDeclaredHandoffOnClient } from './sessionAgentId';
import type { ComposerSendOutcome, HandoffSendPayload } from './composerHandoffSend';

interface Delivery {
  request: HandoffSuggestionRequest;
  payload: HandoffSendPayload;
  error?: string;
  outcome?: ComposerSendOutcome;
  switchFailed?: boolean;
}

function ownsQueuedSuggestion(request: HandoffSuggestionRequest): boolean {
  return (
    useComposerSessionContextStore.getState().handoffSuggestionRequest === request &&
    useProjectStore.getState().currentSessionId === request.sessionId
  );
}

export function useQueuedHandoffSuggestion(input: {
  sessionId?: string | null;
  isComposerBusy: boolean;
  setPromptValue: (value: string) => void;
  sendPrompt: (payload: HandoffSendPayload) => Promise<ComposerSendOutcome | undefined>;
  inspectRequest: (sessionId: string, requestId: string) => Promise<ComposerSendOutcome>;
}) {
  const request = useComposerSessionContextStore((state) => state.handoffSuggestionRequest);
  const activeTurn = useComposerSessionContextStore((state) => state.activeTurn);
  const isPromptSending = useComposerSessionContextStore((state) => state.isPromptSending);
  const [ready, setReady] = useState<Delivery | null>(null);
  const claimed = useRef<Delivery | null>(null);
  const retrying = useRef(false);
  const callbacks = useRef(input);
  callbacks.current = input;
  useEffect(() => {
    if (!request || request.sessionId !== input.sessionId || !ownsQueuedSuggestion(request)) {
      setReady(null);
      return;
    }
    const deliver = (prompt: string) => {
      if (request.send)
        setReady({
          request,
          payload: { sessionId: request.sessionId, agentId: request.agentId, prompt },
        });
      else {
        callbacks.current.setPromptValue(prompt);
        useComposerSessionContextStore.getState().clearHandoffSuggestion();
      }
    };
    let mounted = true;
    const live = () => mounted && ownsQueuedSuggestion(request);
    void applyDeclaredHandoffOnClient(request.sessionId, request.agentId, request.label, live)
      .then((result) => {
        if (!live()) return;
        if (!result.ok) throw new Error(result.error || 'Agent switch failed.');
        deliver(result.suggestion?.prompt || request.prompt);
      })
      .catch((error: unknown) => {
        if (!live()) return;
        setReady({
          request,
          payload: { sessionId: request.sessionId, agentId: request.agentId, prompt: '' },
          error: error instanceof Error ? error.message : String(error),
          switchFailed: true,
        });
      });
    return () => {
      mounted = false;
    };
  }, [request, input.sessionId]);

  useEffect(() => {
    if (!ready || ready.error || claimed.current === ready || !ownsQueuedSuggestion(ready.request)) return;
    if (activeTurn || isPromptSending || input.isComposerBusy) return;
    if (!ready.payload.prompt.trim()) return;
    claimed.current = ready;
    void callbacks.current
      .sendPrompt(ready.payload)
      .then((outcome) => {
        if (!ownsQueuedSuggestion(ready.request)) return;
        if (outcome?.status === 'accepted' || outcome?.status === 'cancelled') {
          useComposerSessionContextStore.getState().clearHandoffSuggestion();
          setReady(null);
          return;
        }
        if (!outcome) {
          claimed.current = null;
          return;
        }
        setReady({ ...ready, outcome, error: outcome.error || 'HANDOFF_SEND_FAILED' });
      })
      .catch(() => {
        if (ownsQueuedSuggestion(ready.request))
          setReady({ ...ready, outcome: { status: 'unknown', requestId: '' }, error: 'HANDOFF_DELIVERY_UNCONFIRMED' });
      });
  }, [ready, input.sessionId, input.isComposerBusy, activeTurn, isPromptSending]);

  const retry = async () => {
    if (retrying.current || !ready || !ownsQueuedSuggestion(ready.request)) return;
    retrying.current = true;
    try {
      if (ready.switchFailed) {
        useComposerSessionContextStore.getState().queueHandoffSuggestion({ ...ready.request });
      } else if (ready.outcome?.status === 'unknown') {
        const outcome = await callbacks.current.inspectRequest(ready.payload.sessionId, ready.outcome.requestId);
        if (!ownsQueuedSuggestion(ready.request)) return;
        if (outcome.status === 'accepted') {
          useComposerSessionContextStore.getState().clearHandoffSuggestion();
          setReady(null);
        } else {
          setReady({ ...ready, outcome, error: outcome.error || 'HANDOFF_DELIVERY_UNCONFIRMED' });
        }
      } else {
        claimed.current = null;
        setReady({ ...ready, error: undefined, outcome: undefined });
      }
    } finally {
      retrying.current = false;
    }
  };
  return {
    phase: request ? (claimed.current?.request === request ? ('preparing' as const) : ('handoff' as const)) : undefined,
    error: ready && request === ready.request ? ready.error : undefined,
    checking: ready?.outcome?.status === 'unknown',
    retry,
  };
}
