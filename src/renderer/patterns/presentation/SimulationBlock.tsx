import { useEffect, useMemo, useRef, useState } from 'react';
import { sampleSimulation, type SimulationFrame, type SimulationInput } from '@shared/utils/simulation';
import { useI18n } from '../../i18n';
import { useWorkspaceValue } from '../../hooks/useWorkspaceValue';
import { IconButton } from '../../ui/IconButton';
import { Icon } from '../../ui/Icon';
import { Input } from '../../ui/Input';
import { Slider } from '../../ui/Slider';
import { SimulationPlot, snapControl } from './SimulationPlot';
import { usePresentationSurface } from './presentationSurface';
import type { SurfaceNodeView } from '@shared/types/surface';
import './SimulationBlock.css';

type Model = Extract<SurfaceNodeView, { type: 'simulation' }>;
const number = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5 });

const changeFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 4, signDisplay: 'exceptZero' });
function useSample(input: SimulationInput, print: boolean) {
  const [frame, set] = useState<{ input: SimulationInput; result: SimulationFrame | null } | null>(null);
  const worker = useRef<Worker | null>(null);
  useEffect(() => {
    if (print) return;
    const instance = new Worker(new URL('./simulation.worker.ts', import.meta.url), { type: 'module' });
    worker.current = instance;
    return () => {
      instance.terminate();
      worker.current = null;
    };
  }, [print]);
  useEffect(() => {
    const instance = worker.current;
    if (!instance) return;
    let active = true;
    const tick = requestAnimationFrame(() => {
      const channel = new MessageChannel();
      channel.port1.onmessage = (event: MessageEvent<SimulationFrame | null>) => {
        if (active) set({ input, result: event.data });
        channel.port1.close();
      };
      instance.onerror = () => {
        if (active) set({ input, result: null });
        channel.port1.close();
      };
      instance.postMessage(input, [channel.port2]);
    });
    return () => {
      active = false;
      cancelAnimationFrame(tick);
    };
  }, [input]);
  if (print) return { result: sampleSimulation(input), input };
  return frame?.input.simulation === input.simulation ? frame : undefined;
}

function NumericControl({
  axis,
  value,
  change,
}: {
  axis: Model['controls'][number];
  value: number;
  change: (n: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null && draft.trim() && Number.isFinite(Number(draft))) change(snapControl(axis, Number(draft)));
    setDraft(null);
  };
  return (
    <Input
      type="number"
      inputSize="sm"
      min={axis.min}
      max={axis.max}
      step={axis.step}
      aria-label={axis.label}
      value={draft ?? value}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.currentTarget.blur();
        }
        if (e.key === 'Escape') {
          e.stopPropagation();
          setDraft(null);
        }
      }}
    />
  );
}

export function SimulationBlock({ model, path }: { model: Model; path: string }) {
  const { t } = useI18n();
  const { mode, identity, pageTitle } = usePresentationSurface();
  const print = mode === 'print';
  const [saved, write] = useWorkspaceValue<string>(identity && !print ? identity + path : '', '');
  const input = useMemo(() => {
    const parts = saved.split(',');
    const values = Object.fromEntries(Object.entries(model.inputs).map(([name, v]) => [name, v.value]));
    model.controls.forEach((c, i) => {
      const n = Number(parts[i]);
      values[c.name] = parts[i] && Number.isFinite(n) && n >= c.min && n <= c.max ? n : c.initial;
    });
    return { simulation: model, values };
  }, [model, saved]);
  const sample = useSample(input, print);
  const changed = sample && model.controls.some((c) => sample.input.values[c.name] !== c.initial);
  const frame = sample?.result;
  const axis = model.controls[0]!;
  const change = (name: string, n: number) =>
    write(model.controls.map((c) => (c.name === name ? n : input.values[c.name])).join(','));
  const formatChange = (delta: number, unit?: string) => {
    const value = changeFormat.format(delta);
    return unit === '%' || unit === '％'
      ? t('chat.simPoints', { value })
      : t('chat.simDelta', { value: value + (unit ? ' ' + unit : '') });
  };
  const groups = useMemo(() => {
    const units = new Map<string, number[]>();
    model.series.forEach(({ unit }, index) => {
      const key = unit?.trim() ?? '';
      const indices = units.get(key) ?? [];
      indices.push(index);
      units.set(key, indices);
    });
    return Array.from(units);
  }, [model.series]);
  const current = (sample?.input ?? input).values[axis.name]!;
  return (
    <div className="simulation-block" aria-busy={sample?.input !== input}>
      <header>
        {model.title !== pageTitle ? <strong>{model.title}</strong> : null}
        <span>{t('chat.simulated')}</span>
        {print ? null : (
          <IconButton size="sm" label={t('chat.simReset')} data-tooltip={t('chat.simReset')} onClick={() => write('')}>
            <Icon name="refresh" size={16} />
          </IconButton>
        )}
      </header>
      <div className="simulation-results">
        {model.series.map((line, i) => (
          <div key={i}>
            <span>{line.label}</span>
            <strong>
              {frame ? number.format(frame.values[i]!) : '—'}
              {line.unit && <small>{line.unit}</small>}
            </strong>
            <div className="simulation-delta">
              {frame && changed ? formatChange(frame.values[i]! - frame.initial[i]!, line.unit) : null}
            </div>
          </div>
        ))}
      </div>
      {frame === null ? (
        <p role="status">{t('chat.simInvalid')}</p>
      ) : (
        groups.map(([unit, indices]) => (
          <div key={unit} className={groups.length > 1 ? 'simulation-lane' : 'simulation-plot'}>
            {groups.length > 1 && <span>{unit || indices.map((i) => model.series[i]!.label).join(' · ')}</span>}
            <div className="simulation-chart">
              {frame && (
                <SimulationPlot
                  unit={unit}
                  groups={groups}
                  frame={frame}
                  axis={axis}
                  value={current}
                  onChange={print ? undefined : (n) => change(axis.name, n)}
                />
              )}
            </div>
          </div>
        ))
      )}
      <div className="simulation-controls">
        {model.controls.map((c) => (
          <div className="simulation-control" key={c.name}>
            <span>{c.label}</span>
            {print ? (
              <output>{number.format(input.values[c.name]!)}</output>
            ) : (
              <>
                <Slider
                  aria-label={c.label}
                  min={c.min}
                  max={c.max}
                  step={c.step}
                  value={input.values[c.name]!}
                  onValueChange={(n) => change(c.name, n)}
                />
                <NumericControl axis={c} value={input.values[c.name]!} change={(n) => change(c.name, n)} />
              </>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
