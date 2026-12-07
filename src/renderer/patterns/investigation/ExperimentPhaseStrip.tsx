import {
  EXPERIMENT_PHASES,
  type ExperimentFigure,
  type ExperimentPhaseState,
} from '@shared/types/investigationFigures';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/cn';
import { Icon, type IconName } from '../../ui/Icon';

const STATE_ICON: Record<ExperimentPhaseState, IconName> = {
  verified: 'check',
  missing: 'minus',
  invalid: 'warning',
};

/**
 * The five signed steps of an experiment in order, each with an icon and its state in words: whether its receipt
 * verifies, is missing, or no longer verifies. Color only repeats what the icon and the words say.
 */
export function ExperimentPhaseStrip({ phases }: { phases: ExperimentFigure['phases'] }) {
  const { t } = useI18n();
  return (
    <ol className="investigation-phase-strip" aria-label={t('investigationReader.phaseStrip')}>
      {EXPERIMENT_PHASES.map((phase) => {
        const state = phases[phase];
        return (
          <li key={phase} className={cn('investigation-phase', `is-${state}`)}>
            <Icon name={STATE_ICON[state]} size={14} className="investigation-phase-icon" />
            <span className="investigation-phase-name">{t(`investigationReader.phase.${phase}`)}</span>
            <span className="investigation-phase-state">{t(`investigationReader.phaseState.${state}`)}</span>
          </li>
        );
      })}
    </ol>
  );
}
