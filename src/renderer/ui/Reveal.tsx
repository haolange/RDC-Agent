import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { prefersReducedMotion } from '../lib/motion';
import './Reveal.css';

interface RevealProps {
  open: boolean;
  animate?: boolean;
  preview?: ReactNode;
  /** The render form keeps a folded list's locator mounted without mounting its rows. */
  children: ReactNode | ((visible: boolean) => ReactNode);
}

/**
 * Reveal in normal flow. During a switch both layers keep their natural width and height.
 * Only the clipping frame changes size, so the departing text never rewraps or disappears early.
 */
export function Reveal({ open, preview, children, animate = true }: RevealProps) {
  const frame = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const excerpt = useRef<HTMLDivElement>(null);
  const [settled, setSettled] = useState<boolean | null>(open);
  const last = useRef<ReactNode>(null);
  const previous = useRef(open);
  const motion = useRef<Animation[]>([]);
  const moving = animate && (previous.current !== open || settled !== open);
  const render = typeof children === 'function';
  useLayoutEffect(() => {
    if (open && typeof children !== 'function') last.current = children;
    if (!open && !moving) last.current = null;
  });
  useLayoutEffect(
    () => () => {
      for (const a of motion.current) a.cancel();
    },
    [],
  );
  useLayoutEffect(() => {
    const box = frame.current;
    if (previous.current === open) return;
    previous.current = open;
    const incoming = open ? body.current : excerpt.current;
    const outgoing = open ? excerpt.current : body.current;
    const running = motion.current;
    const stop = () => {
      for (const a of running) {
        a.onfinish = null;
        a.cancel();
      }
      running.length = 0;
    };
    if (!animate || !box || typeof box.animate !== 'function' || prefersReducedMotion()) {
      stop();
      setSettled(open);
      return;
    }
    const from = running.length ? box.getBoundingClientRect().height : (outgoing?.getBoundingClientRect().height ?? 0);
    const to = incoming?.getBoundingClientRect().height ?? 0;
    const opacity = (el: HTMLElement | null, initial: number) =>
      el && running.length ? Number(getComputedStyle(el).opacity) : initial;
    const full = body.current;
    const short = excerpt.current;
    const seam = short && running.length ? getComputedStyle(short).maskPosition : null;
    const enter = opacity(incoming, 0);
    const leave = opacity(outgoing, 1);
    stop();
    const style = getComputedStyle(box);
    const duration = parseFloat(
      style.getPropertyValue(Math.abs(to - from) > 120 ? '--duration-slow' : '--duration-base'),
    );
    const easing = style.getPropertyValue('--ease-standard').trim();
    if (!duration || (!from && !to)) {
      setSettled(open);
      return;
    }
    setSettled(null);
    if (short && full) {
      // Exchange the two texts along one shared edge. A crossfade would superimpose unrelated lines.
      const bottom = `center calc(100% + ${short.getBoundingClientRect().height}px + var(--space-10))`;
      const top = 'center 100%';
      const frames = [
        { maskPosition: seam ?? (open ? bottom : top), opacity: 1 },
        { maskPosition: open ? top : bottom, opacity: 1 },
      ];
      const timing = { duration, easing, fill: 'forwards' as const };
      running.push(full.animate(frames, timing), short.animate(frames, timing));
    } else {
      if (incoming)
        running.push(incoming.animate([{ opacity: enter }, { opacity: 1 }], { duration, easing, fill: 'forwards' }));
      if (outgoing)
        running.push(outgoing.animate([{ opacity: leave }, { opacity: 0 }], { duration, easing, fill: 'forwards' }));
    }
    // A late Markdown layout or a resize can still change the destination while it opens.
    // Observe only the natural layer, never our own animated box or a settled streaming list.
    let target = to;
    let resize: Animation;
    const play = (height: number, ms: number) => {
      resize = box.animate(
        [
          { height: height + 'px', overflow: 'clip' },
          { height: target + 'px', overflow: 'clip' },
        ],
        { duration: ms, easing },
      );
      running.push(resize);
      resize.onfinish = () => {
        observer?.disconnect();
        stop();
        setSettled(open);
      };
    };
    const observer =
      incoming && typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            const next = incoming.getBoundingClientRect().height;
            if (Math.abs(next - target) < 1 || resize.playState !== 'running') return;
            const height = box.getBoundingClientRect().height;
            resize.onfinish = null;
            resize.cancel();
            running.pop();
            target = next;
            play(height, parseFloat(style.getPropertyValue('--duration-fast')));
          })
        : null;
    play(from, duration);
    if (incoming) observer?.observe(incoming);
    return () => observer?.disconnect();
  }, [open, animate]);

  if (!open && !moving && !preview && !render) return null;
  return (
    <div ref={frame} className={moving ? 'ui-reveal is-transitioning' : 'ui-reveal'}>
      {preview && (!open || moving) ? (
        <div ref={excerpt} className="ui-reveal-layer ui-reveal-preview" aria-hidden={open}>
          {preview}
        </div>
      ) : null}
      {open || moving || render ? (
        <div ref={body} className="ui-reveal-layer" hidden={!open && !moving} aria-hidden={!open}>
          {render ? children(open || moving) : open ? children : last.current}
        </div>
      ) : null}
    </div>
  );
}
