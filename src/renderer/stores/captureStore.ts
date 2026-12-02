import { create } from 'zustand';
import {
  activateSessionSlice,
  applyActiveSlicePatch,
  removeSessionSlice,
  updateSessionSlice,
  type SessionCacheState,
} from './sessionLru';
import type { CaptureDescriptor, ContextSnapshot, OpenedCaptureState } from '@shared/types/session';

interface CaptureSessionSlice {
  captures: CaptureDescriptor[];
  contextSnapshot: ContextSnapshot | null;
  openedCapture: OpenedCaptureState | null;
}

interface CaptureState extends CaptureSessionSlice, SessionCacheState<CaptureSessionSlice> {
  activateSession: (sessionId: string | null) => void;
  setSessionContextSnapshot: (
    sessionId: string,
    snapshot: ContextSnapshot | null,
    captures?: CaptureDescriptor[],
  ) => void;
  setSessionOpenedCapture: (sessionId: string, openedCapture: OpenedCaptureState | null) => void;
  removeSession: (sessionId: string) => void;
  setContextSnapshot: (snapshot: ContextSnapshot | null) => void;
  setCaptures: (captures: CaptureDescriptor[]) => void;
  addCapture: (capture: CaptureDescriptor) => void;
  updateCapture: (captureId: string, patch: Partial<CaptureDescriptor>) => void;
  removeCapture: (captureId: string) => void;
  setOpenedCapture: (openedCapture: OpenedCaptureState | null) => void;
  reset: () => void;
}

const emptyCaptureSlice = (): CaptureSessionSlice => ({
  captures: [],
  contextSnapshot: null,
  openedCapture: null,
});
const extractCaptureSlice = (state: CaptureSessionSlice): CaptureSessionSlice => ({
  captures: state.captures,
  contextSnapshot: state.contextSnapshot,
  openedCapture: state.openedCapture,
});
const notProtected = (): boolean => false;
const commitActive = (state: CaptureState, patch: Partial<CaptureSessionSlice>) =>
  applyActiveSlicePatch(state, patch, extractCaptureSlice, notProtected);

export const useCaptureStore = create<CaptureState>((set) => ({
  ...emptyCaptureSlice(),
  activeSessionId: null,
  bySessionId: {},
  lruOrder: [],

  activateSession: (sessionId) =>
    set((state) => activateSessionSlice(state, sessionId, emptyCaptureSlice, extractCaptureSlice, notProtected)),
  setSessionContextSnapshot: (sessionId, contextSnapshot, captures) =>
    set((state) =>
      updateSessionSlice(
        state,
        sessionId,
        emptyCaptureSlice,
        extractCaptureSlice,
        (slice) => ({
          ...slice,
          contextSnapshot,
          ...(captures !== undefined
            ? { captures }
            : contextSnapshot
              ? { captures: contextSnapshot.captureDescriptors }
              : { captures: [] }),
        }),
        notProtected,
      ),
    ),
  setSessionOpenedCapture: (sessionId, openedCapture) =>
    set((state) =>
      updateSessionSlice(
        state,
        sessionId,
        emptyCaptureSlice,
        extractCaptureSlice,
        (slice) => ({ ...slice, openedCapture }),
        notProtected,
      ),
    ),
  removeSession: (sessionId) => set((state) => removeSessionSlice(state, sessionId, emptyCaptureSlice)),

  setContextSnapshot: (contextSnapshot) => set((state) => commitActive(state, { contextSnapshot })),
  setCaptures: (captures) => set((state) => commitActive(state, { captures })),
  addCapture: (capture) =>
    set((state) =>
      commitActive(state, {
        captures: state.captures.some((entry) => entry.id === capture.id)
          ? state.captures.map((entry) => (entry.id === capture.id ? { ...entry, ...capture } : entry))
          : [...state.captures, capture],
      }),
    ),
  updateCapture: (captureId, patch) =>
    set((state) =>
      commitActive(state, {
        captures: state.captures.map((entry) => (entry.id === captureId ? { ...entry, ...patch } : entry)),
      }),
    ),
  removeCapture: (captureId) =>
    set((state) => commitActive(state, { captures: state.captures.filter((entry) => entry.id !== captureId) })),
  setOpenedCapture: (openedCapture) => set((state) => commitActive(state, { openedCapture })),
  reset: () => set({ ...emptyCaptureSlice(), activeSessionId: null, bySessionId: {}, lruOrder: [] }),
}));
