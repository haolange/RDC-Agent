import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';

export interface WindowRange {
  start: number;
  end: number;
}

export interface WindowedListOptions {
  /** Row keys in order; a row keeps its measured height under its key while rows are added around it. */
  keys: readonly string[];
  /** Whether rows outside the viewport are left unmounted. */
  enabled: boolean;
  /** Height assumed for a row that has not been measured yet. */
  estimate: number;
  /** Rows mounted beyond each edge of the viewport. */
  overscan: number;
  /** Rows mounted before the first measurement of the viewport. */
  initialCount: number;
  /** The element that scrolls the list; looked up after every render, so a list can change scrollers. */
  scrollerOf: (list: HTMLElement) => HTMLElement | null;
  /** Spacer elements the list renders around its window; they are not rows. */
  spacerClassName: string;
  /** A row that ends above the viewport keeps the view put when its height changes (see `anchorCorrection`). */
  anchorAbove?: boolean;
}

export interface WindowedList<T extends HTMLElement> {
  listRef: RefObject<T>;
  range: WindowRange;
  /** Heights of the spacers standing in for the unmounted rows before and after the window. */
  spacers: { top: number; bottom: number };
  /** The top of a row inside the list as laid out by the latest render. */
  rowOffset: (index: number) => number;
  updateRange: () => void;
}

/** A scroll event this recent means a scroll gesture or its animation is still moving the scroller. */
const SCROLL_SETTLE_MS = 160;

/** Rows are keyed, so a row keeps its measured height and DOM while rows arrive before or after it. */
export function windowOffsets(
  keys: readonly string[],
  heights: ReadonlyMap<string, number>,
  estimate: number,
): number[] {
  const offsets = [0];
  for (const key of keys) offsets.push(offsets[offsets.length - 1] + (heights.get(key) ?? estimate));
  return offsets;
}

function indexAtOffset(offsets: number[], value: number): number {
  let low = 0;
  let high = offsets.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high + 1) / 2);
    if (offsets[middle] <= value) low = middle;
    else high = middle - 1;
  }
  return Math.min(low, offsets.length - 2);
}

/**
 * How a height change of rows above the viewport is kept from moving the view. Writing `scrollTop` cancels a scroll
 * animation in flight (a wheel's smooth scroll, a touchpad's momentum), so while the reader scrolls the change goes into
 * the top spacer instead, as far as the spacer can take it; the rest, and any change at rest, moves the scroller.
 */
export function anchorCorrection(
  delta: number,
  topSpacer: number,
  scrolling: boolean,
): { spacerShift: number; scrollBy: number } {
  if (!scrolling) return { spacerShift: 0, scrollBy: delta };
  const absorbed = Math.min(delta, topSpacer);
  return { spacerShift: -absorbed, scrollBy: delta - absorbed };
}

/** The list's top inside its scroller's content, and the viewport's top relative to the list. */
function viewportOf(list: HTMLElement, scroller: HTMLElement): { listTop: number; viewStart: number } {
  const listTop = list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  return { listTop, viewStart: scroller.scrollTop - listTop };
}

interface MeasuringState {
  observer: ResizeObserver;
  rows: Map<Element, number>;
}

interface LatestRender {
  keys: readonly string[];
  offsets: number[];
  range: WindowRange;
  scrollerOf: (list: HTMLElement) => HTMLElement | null;
  estimate: number;
  /** How far the rendered rows sit from `offsets`: height changes absorbed by the top spacer while scrolling. */
  shift: number;
}

/** One observer for the mounted rows; a height change above the viewport is corrected through `correct`. */
function createRowMeasurer(input: {
  listRef: RefObject<HTMLElement>;
  latest: MutableRefObject<LatestRender>;
  heights: Map<string, number>;
  anchorAbove: () => boolean;
  scrolling: () => boolean;
  correct: (spacerShift: number, scrollBy: number) => void;
}): MeasuringState {
  const { listRef, latest, heights } = input;
  const state: MeasuringState = {
    rows: new Map(),
    observer: new ResizeObserver((entries) => {
      const host = listRef.current;
      const scroller = host ? latest.current.scrollerOf(host) : null;
      const viewStart = input.anchorAbove() && host && scroller ? viewportOf(host, scroller).viewStart : null;
      const { keys, offsets, estimate, shift, range } = latest.current;
      let changed = false;
      let anchorDelta = 0;
      for (const entry of entries) {
        const index = state.rows.get(entry.target);
        const key = index === undefined ? undefined : keys[index];
        if (index === undefined || key === undefined) continue;
        const height = entry.borderBoxSize[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
        if (!Number.isFinite(height) || height <= 0) continue;
        const prior = heights.get(key);
        if (prior !== undefined && Math.abs(prior - height) < 1) continue;
        if (viewStart !== null && (offsets[index + 1] ?? 0) + shift <= viewStart) {
          anchorDelta += height - (prior ?? estimate);
        }
        heights.set(key, height);
        changed = true;
      }
      if (!changed) return;
      // A window starting at the first row has no top spacer to take the change.
      const topSpacer = (offsets[range.start] ?? 0) + shift;
      const correction = anchorCorrection(anchorDelta, topSpacer, range.start > 0 && input.scrolling());
      input.correct(correction.spacerShift, correction.scrollBy);
    }),
  };
  return state;
}

/**
 * Scroll windowing with measured row heights, shared by the transcript and Working's row lists: only the rows near
 * the viewport mount, spacers stand in for the rest, and one ResizeObserver measures the mounted rows.
 */
export function useWindowedList<T extends HTMLElement>(options: WindowedListOptions): WindowedList<T> {
  const { keys, enabled, estimate, overscan, initialCount, scrollerOf, spacerClassName, anchorAbove = false } = options;
  const count = keys.length;
  const listRef = useRef<T>(null);
  const heights = useRef(new Map<string, number>());
  const shift = useRef(0);
  const [revision, setRevision] = useState(0);
  const [range, setRange] = useState<WindowRange>({ start: 0, end: Math.min(count, initialCount) });
  const offsets = windowOffsets(keys, heights.current, estimate);
  // A shift lives in the top spacer; a window that starts at the first row, or a spacer it would make negative, has
  // no room for it, so this render lays the rows out at their offsets and the layout effect below moves the scroller.
  const settleRequested = useRef(false);
  const renderedShift =
    !settleRequested.current && enabled && range.start > 0 && (offsets[range.start] ?? 0) + shift.current >= 0
      ? shift.current
      : 0;
  // Callbacks read the latest render through a ref, so they stay the same while rows stream in.
  const latest = useRef<LatestRender>({ keys, offsets, range, scrollerOf, estimate, shift: renderedShift });
  latest.current = { keys, offsets, range, scrollerOf, estimate, shift: renderedShift };

  const updateRange = useCallback(() => {
    const list = listRef.current;
    if (!list || !enabled) return;
    const scroller = latest.current.scrollerOf(list);
    if (!scroller) {
      setRange((current) => (current.start === 0 && current.end === count ? current : { start: 0, end: count }));
      return;
    }
    // Rendered rows sit `shift` away from their offsets; the window is chosen in offset space.
    const top = viewportOf(list, scroller).viewStart - latest.current.shift;
    const viewStart = Math.max(0, top);
    const viewEnd = viewStart + scroller.clientHeight;
    const start = Math.max(0, indexAtOffset(latest.current.offsets, viewStart) - overscan);
    const end = Math.min(count, indexAtOffset(latest.current.offsets, viewEnd) + overscan + 1);
    setRange((current) => (current.start === start && current.end === end ? current : { start, end }));
  }, [count, enabled, overscan]);
  const rowOffset = useCallback((index: number) => (latest.current.offsets[index] ?? 0) + latest.current.shift, []);

  // A spacer change renders synchronously, so it lands in the frame that measured the rows, before paint; the scroll
  // part is applied by the layout effect below, ahead of the range update that reads the position.
  const pendingScroll = useRef(0);
  const correct = useCallback((spacerShift: number, scrollBy: number) => {
    if (!spacerShift) {
      const scroller = listRef.current ? latest.current.scrollerOf(listRef.current) : null;
      if (scroller && scrollBy) scroller.scrollTop += scrollBy;
      setRevision((value) => value + 1);
      return;
    }
    shift.current += spacerShift;
    pendingScroll.current += scrollBy;
    flushSync(() => setRevision((value) => value + 1));
  }, []);
  // A spacer shift lasts only while the reader scrolls: once the scroller settles, the rows return to their offsets
  // and the scroller moves by the same amount, a scroll write with no animation left to cancel.
  const lastScrollAt = useRef(-Infinity);
  const settleTimer = useRef(0);
  const settleShift = useCallback(() => {
    settleTimer.current = 0;
    if (!shift.current) return;
    settleRequested.current = true;
    flushSync(() => setRevision((value) => value + 1));
  }, []);

  // The scroller can change without the row count changing (Working switching between following and showing
  // everything); after every render the listeners move to whichever element actually scrolls.
  const updateRangeRef = useRef(updateRange);
  updateRangeRef.current = updateRange;
  const binding = useRef<{ scroller: HTMLElement; release: () => void } | null>(null);
  useLayoutEffect(() => {
    const scroller = listRef.current ? latest.current.scrollerOf(listRef.current) : null;
    if (binding.current?.scroller === scroller) return;
    binding.current?.release();
    binding.current = null;
    if (!scroller) return;
    const onResize = () => updateRangeRef.current();
    const onScroll = () => {
      lastScrollAt.current = performance.now();
      window.clearTimeout(settleTimer.current);
      settleTimer.current = window.setTimeout(settleShift, SCROLL_SETTLE_MS);
      updateRangeRef.current();
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(onResize);
    observer?.observe(scroller);
    binding.current = {
      scroller,
      release: () => {
        scroller.removeEventListener('scroll', onScroll);
        observer?.disconnect();
      },
    };
    onResize();
  });
  // A shift this render could not keep (a settle, or no room in the spacer) moves the scroller instead.
  useLayoutEffect(() => {
    settleRequested.current = false;
    const scrollBy = pendingScroll.current - (shift.current - renderedShift);
    shift.current = renderedShift;
    pendingScroll.current = 0;
    if (!scrollBy) return;
    const scroller = listRef.current ? latest.current.scrollerOf(listRef.current) : null;
    if (scroller) scroller.scrollTop += scrollBy;
  });
  // Before paint: a row appended at the bottom (a message just sent) mounts in the same frame it is added.
  useLayoutEffect(updateRange, [count, revision, updateRange]);

  // Prune height cache when keys disappear (e.g. switching sessions or branches) so stale entries do not accumulate.
  useEffect(() => {
    if (heights.current.size === 0) return;
    const active = new Set(keys);
    for (const storedKey of heights.current.keys()) {
      if (!active.has(storedKey)) heights.current.delete(storedKey);
    }
  }, [keys]);

  // One observer measures the mounted rows; after every render it follows rows mounting and unmounting.
  const measuring = useRef<MeasuringState | null>(null);
  const anchorAboveRef = useRef(anchorAbove);
  anchorAboveRef.current = anchorAbove;
  useEffect(() => {
    const list = listRef.current;
    if (!enabled || !list || typeof ResizeObserver === 'undefined') {
      measuring.current?.observer.disconnect();
      measuring.current = null;
      return;
    }
    measuring.current ??= createRowMeasurer({
      listRef,
      latest,
      heights: heights.current,
      anchorAbove: () => anchorAboveRef.current,
      scrolling: () => performance.now() - lastScrollAt.current < SCROLL_SETTLE_MS,
      correct,
    });
    const state = measuring.current;
    const rows = new Map<Element, number>();
    let index = latest.current.range.start;
    for (const child of list.children) {
      if (!child.classList.contains(spacerClassName)) rows.set(child, index++);
    }
    for (const element of state.rows.keys()) if (!rows.has(element)) state.observer.unobserve(element);
    for (const element of rows.keys()) if (!state.rows.has(element)) state.observer.observe(element);
    state.rows = rows;
  });
  useEffect(
    () => () => {
      window.clearTimeout(settleTimer.current);
      binding.current?.release();
      binding.current = null;
      measuring.current?.observer.disconnect();
      measuring.current = null;
    },
    [],
  );

  const topSpacer = Math.max(0, (offsets[range.start] ?? 0) + renderedShift);
  const bottomSpacer = Math.max(0, (offsets[count] ?? 0) - (offsets[range.end] ?? 0));
  const spacers = { top: topSpacer, bottom: bottomSpacer };
  return { listRef, range, spacers, rowOffset, updateRange };
}
