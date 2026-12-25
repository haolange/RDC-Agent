import { useLayoutEffect, useRef } from 'react';
import { linearScale, niceStep } from '../../ui/charts/chartScale';
import type { SimulationFrame, SimulationControl } from '@shared/utils/simulation';

const ticks = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5, notation: 'compact' });
const palette = [
  '--token-dataviz-series-1',
  '--token-dataviz-series-2',
  '--token-dataviz-series-3',
  '--token-dataviz-series-4',
];

export function snapControl(axis: SimulationControl, value: number) {
  const steps = Math.min(
    Math.max(0, Math.round((value - axis.min) / axis.step)),
    Math.floor((axis.max - axis.min) / axis.step + 1e-10),
  );
  return Math.min(axis.max, Math.max(axis.min, Number((axis.min + steps * axis.step).toPrecision(14))));
}

interface PlotProps {
  frame: SimulationFrame;
  axis: SimulationControl;
  groups: [string, number[]][];
  unit: string;
  value: number;
  onChange?: (value: number) => void;
}

function paint(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  { frame, axis, value, groups, unit }: PlotProps,
) {
  const w = canvas.clientWidth,
    h = canvas.clientHeight;
  const scale = Math.min(3, window.devicePixelRatio);
  canvas.width = w * scale;
  canvas.height = h * scale;
  ctx.scale(scale, scale);
  const style = getComputedStyle(canvas);
  const ink = (token: string) => style.getPropertyValue(token).trim();
  ctx.font = style.fontSize + ' ' + style.fontFamily;
  const bottom = h - 30;
  // Reserve the same label gutter for every unit so the sweep cursor stays aligned.
  const scales = groups.map(([, ids]) =>
    linearScale(
      ids.flatMap((i) => [...frame.lines[i]!, frame.values[i]!]),
      [bottom, 11],
      5,
    ),
  );
  const lane = groups.findIndex(([key]) => key === unit);
  const indices = groups[lane]![1];
  const y = scales[lane]!;
  const left = Math.min(
    w / 3,
    Math.max(...scales.flatMap((s) => s.ticks.map((t) => ctx.measureText(ticks.format(t)).width))) + 14,
  );
  const right = Math.max(left + 1, w - 12);
  const span = axis.max - axis.min;
  const x = (n: number) => left + ((right - left) * (n - axis.min)) / span;
  const stroke = (x1: number, y1: number, x2: number, y2: number) => {
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  };
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  ctx.fillStyle = ink('--token-text-secondary');
  for (const tick of y.ticks) {
    const top = y.at(tick);
    ctx.fillText(ticks.format(tick), left - 12, top, left - 12);
    ctx.strokeStyle = ink(tick === 0 ? '--token-dataviz-axis' : '--token-dataviz-grid');
    ctx.setLineDash(tick === 0 ? [] : [3, 4]);
    stroke(left, top, right, top);
  }
  const count = Math.max(2, Math.floor((right - left) / 76));
  const step = niceStep(span, count);
  const first = Math.ceil(axis.min / step);
  const stops = [
    axis.min,
    ...Array.from({ length: count + 1 }, (_, i) => (first + i) * step).filter(
      (n) => n > axis.min + step * 0.38 && n < axis.max - step * 0.38,
    ),
    axis.max,
  ];
  const cursor = x(value);
  const tag = ticks.format(value);
  const tagWidth = ctx.measureText(tag).width + 16;
  const center = Math.max(tagWidth / 2, Math.min(w - tagWidth / 2, cursor));
  ctx.textAlign = 'center';
  let last = -Infinity;
  for (const n of stops) {
    const label = ticks.format(n);
    const half = ctx.measureText(label).width / 2;
    const px = Math.min(w - half, x(n));
    if (px - half < last + 10 || px + half > w || Math.abs(px - center) < tagWidth / 2 + half + 8) continue;
    ctx.fillText(label, px, bottom + 18);
    last = px + half;
  }
  ctx.setLineDash([]);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  indices.forEach((series, index) => {
    const line = frame.lines[series]!;
    const color = ink(palette[series]!);
    ctx.strokeStyle = color;
    ctx.lineWidth = index === 0 ? 2.5 : 1.75;
    ctx.beginPath();
    line.forEach((n, i) => ctx.lineTo(left + ((right - left) * i) / (line.length - 1), y.at(n)));
    ctx.stroke();
    if (index === 0) {
      ctx.lineTo(right, y.at(0));
      ctx.lineTo(left, y.at(0));
      ctx.closePath();
      const gradient = ctx.createLinearGradient(0, 0, 0, bottom);
      gradient.addColorStop(0, color);
      gradient.addColorStop(1, 'transparent');
      ctx.fillStyle = gradient;
      ctx.globalAlpha = indices.length === 1 ? 0.16 : 0.08;
      ctx.fill();
      ctx.globalAlpha = 1;
    }
  });
  ctx.lineWidth = 1;
  ctx.strokeStyle = ink('--token-text-link');
  ctx.setLineDash([3, 4]);
  stroke(cursor, 8, cursor, bottom + 4);
  ctx.setLineDash([]);
  indices.forEach((series, i) => {
    const n = frame.values[series]!;
    const dot = (r: number) => {
      ctx.beginPath();
      ctx.arc(cursor, y.at(n), r, 0, Math.PI * 2);
      ctx.fill();
    };
    ctx.fillStyle = ink(palette[series]!);
    dot(i === 0 ? 5 : 4);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = ink('--token-bg-panel');
    ctx.stroke();
  });
  ctx.fillStyle = ink('--token-text-primary');
  ctx.beginPath();
  ctx.roundRect(center - tagWidth / 2, bottom + 7, tagWidth, 22, 6);
  ctx.fill();
  ctx.fillStyle = ink('--token-bg-panel');
  ctx.fillText(tag, center, bottom + 18);
  return (px: number) => snapControl(axis, axis.min + (span * (px - left)) / (right - left));
}

export function SimulationPlot({ frame, axis, value, groups, unit, onChange }: PlotProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const map = useRef<((px: number) => number) | null>(null);
  useLayoutEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const draw = () => {
      if (canvas.clientWidth && canvas.clientHeight)
        map.current = paint(canvas, ctx, { frame, axis, value, groups, unit });
    };
    draw();
    const resize = new ResizeObserver(draw);
    resize.observe(canvas);
    const theme = new MutationObserver(draw);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    return () => {
      resize.disconnect();
      theme.disconnect();
    };
  }, [frame, axis, value, groups, unit]);
  const pick = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (map.current && onChange) onChange(map.current(e.clientX - e.currentTarget.getBoundingClientRect().left));
  };
  return (
    <canvas
      aria-label={[axis.label, unit].filter(Boolean).join(' · ')}
      role="img"
      ref={ref}
      onPointerDown={(e) => {
        if (!onChange || e.button !== 0 || !e.isPrimary) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        pick(e);
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) pick(e);
      }}
    />
  );
}
