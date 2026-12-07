import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { cn } from '../lib/cn';
import { prefersReducedMotion } from '../lib/motion';
import './PageStack.css';

export interface PageStackProps<Page extends { key: string }> {
  /** The pages from the root up; the last one is shown. */
  stack: readonly Page[];
  renderPage: (page: Page) => ReactNode;
  /**
   * The scroller the stack sits in. Each page keeps its own position in it: a pushed page starts at the top, and a page
   * gone back to is where it was left.
   */
  scrollerRef?: RefObject<HTMLElement>;
  className?: string;
}

/** The page that is leaving, kept until its exit has played: the top that was pushed over, or the one popped off. */
interface Leaving<Page> {
  page: Page;
  direction: 'push' | 'pop';
}

/** Longest a page transition plays; a safety net for a page that never reports animationend. */
const TRANSITION_FALLBACK_MS = 400;

/**
 * Pages over one another in a single surface. Pushing slides the new page in from the right while the old one leaves
 * to the left; popping plays it back. Every page in the stack stays mounted, hidden below the top, so going back finds
 * a page as it was left; the popped page stays only for its exit. Under reduced motion pages switch at once.
 */
export function PageStack<Page extends { key: string }>({
  stack,
  renderPage,
  scrollerRef,
  className,
}: PageStackProps<Page>) {
  const top = stack[stack.length - 1]!;
  useScrollMemory(scrollerRef, stack);
  const [shown, setShown] = useState({ key: top.key, depth: stack.length, page: top });
  const [leaving, setLeaving] = useState<Leaving<Page> | null>(null);
  if (shown.key !== top.key) {
    const direction = stack.length > shown.depth ? 'push' : 'pop';
    setLeaving(prefersReducedMotion() ? null : { page: shown.page, direction });
    setShown({ key: top.key, depth: stack.length, page: top });
  } else if (shown.page !== top) {
    setShown({ ...shown, page: top });
  }
  const enteringRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!leaving) return undefined;
    const element = enteringRef.current;
    const finish = (event?: AnimationEvent) => {
      if (event && event.target !== element) return;
      setLeaving(null);
    };
    element?.addEventListener('animationend', finish);
    const fallback = window.setTimeout(finish, TRANSITION_FALLBACK_MS);
    return () => {
      element?.removeEventListener('animationend', finish);
      window.clearTimeout(fallback);
    };
  }, [leaving]);
  // A popped page is gone from the stack; it renders once more, in its old place, while it leaves.
  const popped = leaving?.direction === 'pop' ? leaving.page : null;
  const pages = popped ? [...stack, popped] : stack;
  return (
    <div className={cn('ui-page-stack', leaving && 'is-transitioning', className)} data-direction={leaving?.direction}>
      {pages.map((page) => {
        const isTop = page.key === top.key;
        const isLeaving = leaving?.page.key === page.key;
        return (
          <StackPage
            key={page.key}
            pageRef={isTop ? enteringRef : undefined}
            state={isTop ? (leaving ? 'entering' : 'top') : isLeaving ? 'leaving' : 'below'}
          >
            {renderPage(page)}
          </StackPage>
        );
      })}
    </div>
  );
}

/**
 * Each page's scroll position in the shared scroller. The position is followed as the person scrolls, so what is saved
 * for a page is where they left it, not where the browser clamped the scroller once a shorter page replaced it. A
 * page's position is dropped once the page leaves the stack, so a later page at the same depth starts at the top.
 */
function useScrollMemory<Page extends { key: string }>(
  scrollerRef: RefObject<HTMLElement> | undefined,
  stack: readonly Page[],
) {
  const topKey = stack[stack.length - 1]!.key;
  const position = useRef(0);
  const saved = useRef(new Map<string, number>());
  const shownKey = useRef(topKey);
  useEffect(() => {
    const scroller = scrollerRef?.current;
    if (!scroller) return undefined;
    const follow = () => {
      position.current = scroller.scrollTop;
    };
    scroller.addEventListener('scroll', follow, { passive: true });
    return () => scroller.removeEventListener('scroll', follow);
  }, [scrollerRef]);
  useLayoutEffect(() => {
    if (shownKey.current === topKey) return;
    saved.current.set(shownKey.current, position.current);
    shownKey.current = topKey;
    for (const key of saved.current.keys()) {
      if (!stack.some((page) => page.key === key)) saved.current.delete(key);
    }
    const scroller = scrollerRef?.current;
    if (!scroller) return;
    const restored = saved.current.get(topKey) ?? 0;
    scroller.scrollTop = restored;
    position.current = restored;
  }, [scrollerRef, stack, topKey]);
}

/** One page of the stack. A leaving page is inert, so neither focus nor a pointer reaches it during its exit. */
function StackPage({
  state,
  pageRef,
  children,
}: {
  state: 'top' | 'entering' | 'leaving' | 'below';
  pageRef?: RefObject<HTMLDivElement>;
  children: ReactNode;
}) {
  const ownRef = useRef<HTMLDivElement>(null);
  const ref = pageRef ?? ownRef;
  useLayoutEffect(() => {
    ref.current?.toggleAttribute('inert', state === 'leaving');
  }, [ref, state]);
  return (
    <div
      ref={ref}
      className={cn('ui-page-stack-page', state === 'entering' && 'is-entering', state === 'leaving' && 'is-leaving')}
      hidden={state === 'below'}
      aria-hidden={state === 'leaving' || undefined}
    >
      {children}
    </div>
  );
}
