import React from 'react';

interface Drag {
  id: number;
  start: number;
  left: number;
}

/** Touch and trackpads use native scrolling. Mouse drags can start on links without following them. */
export function WebSourceStrip({ children }: { children: React.ReactNode }) {
  const strip = React.useRef<HTMLDivElement>(null);
  const drag = React.useRef<Drag | null>(null);
  const dragged = React.useRef(false);
  const [dragging, setDragging] = React.useState(false);
  const [edges, setEdges] = React.useState<'start' | 'end' | 'both' | 'none'>('none');
  const overflow = edges !== 'none';

  React.useLayoutEffect(() => {
    const el = strip.current!;
    const measure = () => {
      const left = Math.round(el.scrollLeft);
      const start = left > 0;
      const end = left < el.scrollWidth - el.clientWidth;
      setEdges(start && end ? 'both' : start ? 'start' : end ? 'end' : 'none');
    };
    measure();
    el.addEventListener('scroll', measure);
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    observer.observe(el.firstElementChild!);
    return () => {
      el.removeEventListener('scroll', measure);
      observer.disconnect();
    };
  }, []);

  function start(event: React.PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary) return;
    dragged.current = false;
    if (!overflow || event.pointerType === 'touch' || event.button !== 0) return;
    drag.current = { id: event.pointerId, start: event.clientX, left: event.currentTarget.scrollLeft };
  }
  function move(event: React.PointerEvent<HTMLDivElement>) {
    const origin = drag.current;
    if (!origin || event.pointerId !== origin.id) return;
    if (!(event.buttons & 1)) return end(event);
    const dx = event.clientX - origin.start;
    if (!dragged.current) {
      if (Math.abs(dx) < 4) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      dragged.current = true;
      setDragging(true);
    }
    event.currentTarget.scrollLeft = origin.left - dx;
  }
  function end(event: React.PointerEvent<HTMLDivElement>) {
    if (event.pointerId !== drag.current?.id) return;
    drag.current = null;
    setDragging(false);
  }

  return (
    <div
      ref={strip}
      className={['work-process-web-pills', overflow && 'is-scrollable', dragging && 'is-dragging']
        .filter(Boolean)
        .join(' ')}
      data-fade={edges}
      data-testid="work-process-web-pills"
      onDragStart={(event) => event.preventDefault()}
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onClickCapture={(event) => {
        if (dragged.current && event.detail !== 0) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <div className="work-process-web-track">{children}</div>
    </div>
  );
}
