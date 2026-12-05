import { useI18n } from '../../i18n';
import { formatChange, formatScaled, valueScale } from '../../lib/valueFormat';
import type { PresentationBlockView } from '@shared/types/presentationBlocks';

type MetricView = Extract<PresentationBlockView, { type: 'metric' }>;

/**
 * One headline number. A comparison reads "before → after" in one shared unit with the relative change beside it; a
 * share (percent) leaves the change out, since a change of a percentage reads as points or as a ratio alike.
 */
export function MetricBlock({ view }: { view: MetricView }) {
  const { t, language } = useI18n();
  const { value, compareTo } = view;
  const scale = valueScale(value.format, compareTo ? [value.value, compareTo.value] : [value.value]);
  const change = compareTo && value.format !== 'percent' ? formatChange(language, compareTo.value, value.value) : null;
  return (
    <div className="presentation-metric">
      <span className="presentation-metric-label">{view.label}</span>
      <span className="presentation-metric-value">{formatScaled(language, value.value, scale)}</span>
      {compareTo ? (
        <span className="presentation-metric-compare">
          <span>
            {t('presentation.compare', {
              before: formatScaled(language, compareTo.value, scale),
              after: formatScaled(language, value.value, scale),
            })}
          </span>
          {change ? <span className="presentation-metric-change">{change}</span> : null}
        </span>
      ) : null}
      {view.caption ? <span className="presentation-metric-caption">{view.caption}</span> : null}
    </div>
  );
}
