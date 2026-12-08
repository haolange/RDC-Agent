import { useRef, type KeyboardEvent } from 'react';
import { cn } from '../lib/cn';
import './RadioGroup.css';

export interface RadioGroupOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
  disabled?: boolean;
  testId?: string;
}

export interface RadioGroupProps<T extends string = string> {
  value: T;
  options: readonly RadioGroupOption<T>[];
  onValueChange: (value: T) => void;
  label: string;
  className?: string;
  disabled?: boolean;
}

/**
 * Shared accessible radio group with arrow-key roving focus and layered semantic surfaces.
 */
export function RadioGroup<T extends string = string>({
  value,
  options,
  onValueChange,
  label,
  className,
  disabled = false,
}: RadioGroupProps<T>) {
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const enabledIndices = options.flatMap((option, index) => (disabled || option.disabled ? [] : [index]));

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (enabledIndices.length === 0) return;
    const pos = enabledIndices.indexOf(index);
    let nextIndex: number | undefined;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      nextIndex = enabledIndices[(pos + 1) % enabledIndices.length];
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      nextIndex = enabledIndices[(pos - 1 + enabledIndices.length) % enabledIndices.length];
    } else if (event.key === 'Home') {
      nextIndex = enabledIndices[0];
    } else if (event.key === 'End') {
      nextIndex = enabledIndices[enabledIndices.length - 1];
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const target = options[nextIndex];
    if (!target) return;
    onValueChange(target.value);
    itemRefs.current[nextIndex]?.focus();
  };

  return (
    <div className={cn('ui-radio-group', className)} role="radiogroup" aria-label={label}>
      {options.map((option, index) => {
        const isSelected = option.value === value;
        const isDisabled = disabled || Boolean(option.disabled);
        const tabIndex =
          isSelected || (!options.some((entry) => entry.value === value) && index === enabledIndices[0]) ? 0 : -1;
        return (
          <button
            key={option.value}
            ref={(node) => {
              itemRefs.current[index] = node;
            }}
            type="button"
            role="radio"
            aria-checked={isSelected}
            disabled={isDisabled}
            tabIndex={isDisabled ? -1 : tabIndex}
            data-testid={option.testId}
            className={cn('ui-radio-option', isSelected && 'is-selected', isDisabled && 'is-disabled')}
            onClick={() => {
              if (!isDisabled) onValueChange(option.value);
            }}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            <span className="ui-radio-indicator" aria-hidden="true" />
            <span className="ui-radio-copy">
              <span className="ui-radio-label">{option.label}</span>
              {option.description ? <span className="ui-radio-description">{option.description}</span> : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}
