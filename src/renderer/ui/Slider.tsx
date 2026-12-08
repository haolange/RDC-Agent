import { useDynStyle } from '../lib/useDynStyle';
import { cn } from '../lib/cn';
import type { InputHTMLAttributes } from 'react';
import './Slider.css';

export interface SliderProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange'> {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onValueChange: (value: number) => void;
}

/**
 * Shared accessible range slider rendered with semantic tokens and a constant light control knob.
 */
export function Slider({
  value,
  min = 0,
  max = 100,
  step = 1,
  onValueChange,
  className,
  disabled,
  ...rest
}: SliderProps) {
  const span = max - min;
  const clamped = Math.min(max, Math.max(min, value));
  const percent = span > 0 ? ((clamped - min) / span) * 100 : 0;
  const fillStyle = useDynStyle({ '--ui-slider-percent': `${percent}%` });

  return (
    <span className={cn('ui-slider', disabled && 'is-disabled', className)} {...fillStyle}>
      <span className="ui-slider-track" aria-hidden="true">
        <span className="ui-slider-fill" />
      </span>
      <input
        {...rest}
        type="range"
        className="ui-slider-input"
        min={min}
        max={max}
        step={step}
        value={clamped}
        disabled={disabled}
        onChange={(event) => onValueChange(Number(event.currentTarget.value))}
      />
    </span>
  );
}
