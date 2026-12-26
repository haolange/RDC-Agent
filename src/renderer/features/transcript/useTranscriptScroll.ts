import { useCallback, useLayoutEffect, useRef, type MutableRefObject } from 'react';
import { useWorkspace } from '../../lib/workspace';
import { useWorkspaceStore } from '../../stores/workspaceStore';

const STICKY_SCROLL_THRESHOLD = 96;

/** A deliberate reveal is reading, even if it starts at the last pixel of the thread. */
export function opensTranscriptDetail(event: React.MouseEvent | React.KeyboardEvent) {
  const { target } = event;
  if (!(target instanceof Element)) return false;
  if ('key' in event) {
    return ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) && !!target.closest('[role="tab"]');
  }
  if (target.closest('[role="tab"][aria-selected="false"]')) return true;
  if (target.closest('details:not([open]) > summary, .work-process-subagent .work-card-preview')) return true;
  const control = target.closest('button, a, input, summary');
  return control ? control.matches('[aria-expanded="false"]') : !!target.closest('.plan-reply-card:not(.is-expanded)');
}

interface LaidOut {
  scrollHeight: number;
  clientHeight: number;
}

/** Reads the container's heights and keeps them as the geometry the reader last saw. */
const readLayout = (container: HTMLDivElement, laidOut: MutableRefObject<LaidOut>): number => {
  laidOut.current = { scrollHeight: container.scrollHeight, clientHeight: container.clientHeight };
  return laidOut.current.scrollHeight;
};

/**
 * Follow new content only while the reader remains near the bottom.
 *
 * A scroll event reads no layout. While streaming, one arrives after every follow, and reading the geometry there
 * forced a layout of the whole transcript each time. The event only marks the position as unsettled; the next follow
 * decision (a commit or a resize) settles it first, measured against the content height the reader saw: the height
 * from the last layout read, so content added since then does not count as the reader leaving the bottom.
 */
export function useTranscriptScroll(messageCount: number, activityAt: number | undefined, sendingRequest?: string) {
  const isEmpty = messageCount === 0;
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const shouldStickToBottom = useRef(true);
  const scrolledSinceSettled = useRef(false);
  const laidOut = useRef<LaidOut>({ scrollHeight: 0, clientHeight: 0 });
  const workspace = useWorkspace();
  const ready = useWorkspaceStore((s) => s.current?.loaded);
  const reading = useWorkspaceStore((s) => Boolean(s.current && s.current.value.active !== 'chat'));
  const restored = useRef<string>();
  useLayoutEffect(() => {
    const element = scrollContainerRef.current;
    if (!workspace || !ready || !element || isEmpty || reading || restored.current === workspace.sessionId) return;
    restored.current = workspace.sessionId;
    const top = useWorkspaceStore.getState().current?.value.views.scroll;
    shouldStickToBottom.current = typeof top !== 'number' || top < 0;
    if (typeof top === 'number' && top >= 0) {
      element.scrollTop = top;
      readLayout(element, laidOut);
    }
  }, [workspace, ready, reading, isEmpty]);
  const settleScroll = useCallback((container: HTMLDivElement) => {
    if (!scrolledSinceSettled.current) return;
    scrolledSinceSettled.current = false;
    const top = container.scrollTop;
    const wasNearBottom = laidOut.current.scrollHeight - top - laidOut.current.clientHeight < STICKY_SCROLL_THRESHOLD;
    // When the Composer shrinks Chromium clamps scrollTop to the new maximum before ResizeObserver runs.
    // That upward move is still at the end, even if it crossed the threshold in the previous layout.
    shouldStickToBottom.current =
      wasNearBottom ||
      (shouldStickToBottom.current && container.scrollHeight - top - container.clientHeight < STICKY_SCROLL_THRESHOLD);
  }, []);
  const readingDetail = useRef(false);
  const handleDetailCapture = useCallback((event: React.MouseEvent | React.KeyboardEvent) => {
    if (!opensTranscriptDetail(event)) return;
    readingDetail.current = true;
  }, []);
  // Sending a new user/assistant pair resumes following. Reopening an existing stream keeps the saved position.
  const previous = useRef({ count: messageCount, session: workspace?.sessionId, sendingRequest });
  useLayoutEffect(() => {
    const last = previous.current;
    previous.current = { count: messageCount, session: workspace?.sessionId, sendingRequest };
    if (
      !reading &&
      sendingRequest &&
      sendingRequest !== last.sendingRequest &&
      last.session === workspace?.sessionId &&
      last.count > 0 &&
      messageCount === last.count + 2
    ) {
      readingDetail.current = false;
      scrolledSinceSettled.current = false;
      shouldStickToBottom.current = true;
    }
  }, [messageCount, reading, sendingRequest, workspace?.sessionId]);
  const followContent = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container || container.closest('[hidden]')) return;
    if (readingDetail.current) {
      readingDetail.current = false;
      scrolledSinceSettled.current = true;
    }
    settleScroll(container);
    if (shouldStickToBottom.current) {
      container.scrollTo({ top: readLayout(container, laidOut), behavior: 'auto' });
    }
  }, [settleScroll]);
  /** Resize observations arrive after layout, so their reads are free; they keep the laid-out height current. */
  const followResize = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container || container.closest('[hidden]')) return;
    settleScroll(container);
    const scrollHeight = readLayout(container, laidOut);
    if (!readingDetail.current && shouldStickToBottom.current)
      container.scrollTo({ top: scrollHeight, behavior: 'auto' });
  }, [settleScroll]);
  const handleScroll = useCallback(() => {
    readingDetail.current = false;
    scrolledSinceSettled.current = true;
    const el = scrollContainerRef.current;
    if (!workspace || !ready || reading || !el || restored.current !== workspace.sessionId) return;
    const distance = laidOut.current.scrollHeight - el.scrollTop - laidOut.current.clientHeight;
    const top = distance < STICKY_SCROLL_THRESHOLD ? -1 : Math.round(el.scrollTop);
    if (top !== -1 || useWorkspaceStore.getState().current?.value.views.scroll !== undefined)
      workspace.view('scroll', top);
  }, [workspace, ready, reading]);

  useLayoutEffect(followContent, [followContent, messageCount, activityAt]);
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(followResize);
    const observed = new Set<Element>();
    const refreshTargets = () => {
      const targets = new Set<Element>([container]);
      if (container.firstElementChild) targets.add(container.firstElementChild);
      // A virtual list has a fixed estimated height. Its rendered rows can grow
      // independently when an image loads or a tool disclosure opens.
      container.querySelectorAll('.conversation-thread-item').forEach((row) => targets.add(row));
      for (const target of observed) {
        if (!targets.has(target)) {
          observer.unobserve(target);
          observed.delete(target);
        }
      }
      for (const target of targets) {
        if (!observed.has(target)) {
          observer.observe(target);
          observed.add(target);
        }
      }
    };
    refreshTargets();
    let refreshScheduled = false;
    let disposed = false;
    const scheduleRefresh = () => {
      if (refreshScheduled || disposed) return;
      refreshScheduled = true;
      void Promise.resolve().then(() => {
        refreshScheduled = false;
        if (!disposed) refreshTargets();
      });
    };
    const mutations = new MutationObserver(scheduleRefresh);
    mutations.observe(container, { childList: true, subtree: true });
    return () => {
      disposed = true;
      mutations.disconnect();
      observer.disconnect();
      observed.clear();
    };
  }, [followResize, isEmpty]);

  return { scrollContainerRef, handleScroll, handleDetailCapture };
}
