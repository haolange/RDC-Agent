import React from 'react';
import { resolveHandoffLabel } from '@shared/utils/handoffLabels';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { useI18n } from '../../i18n';
import type { PlanReviewHandoffOption } from '@shared/types/planReview';
import './HandoffActionRow.css';

export interface HandoffActionRowProps {
  options: PlanReviewHandoffOption[];
  onSelect: (option: PlanReviewHandoffOption) => void;
  disabled?: boolean;
  presentation?: 'buttons' | 'decisions';
}

export const HandoffActionRow: React.FC<HandoffActionRowProps> = ({
  options,
  onSelect,
  disabled = false,
  presentation = 'buttons',
}) => {
  const { language } = useI18n();
  return (
    <div className={`handoff-action-row is-${presentation}`} data-testid="handoff-action-row" role="group">
      {options.map((option) => (
        <Button
          key={`${option.agent}:${option.label}`}
          type="button"
          variant={presentation === 'decisions' ? 'secondary' : 'primary'}
          className="handoff-action-row__button"
          disabled={disabled}
          onClick={() => onSelect(option)}
        >
          <span className="handoff-action-row__label">{resolveHandoffLabel(option, language)}</span>
          {presentation === 'decisions' ? (
            <Icon name="chevron-right" size={14} className="handoff-action-row__arrow" />
          ) : null}
        </Button>
      ))}
    </div>
  );
};
