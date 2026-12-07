import { useI18n } from '../../i18n';
import { formatScaled, scaleUnitLabel, valueScale } from '../../lib/valueFormat';
import { ImageCompare } from '../../ui/ImageCompare';
import { BarChart } from '../../ui/charts/BarChart';
import { usePresentationImage } from '../presentation/usePresentationImage';
import { EvidenceImages } from './EvidenceImages';
import { ExperimentPhaseStrip } from './ExperimentPhaseStrip';
import { experimentImageSet, experimentProgress, measurementChart } from './experimentFigureModel';
import type { ExperimentRecord } from '@shared/types/renderdocInvestigation';
import type { ExperimentFigure, ExperimentMeasurement, FigureImage } from '@shared/types/investigationFigures';

function ExperimentCompare({
  sessionId,
  before,
  after,
  diff,
  restored,
}: {
  sessionId: string;
  before: FigureImage;
  after: FigureImage;
  diff?: FigureImage;
  restored?: FigureImage;
}) {
  const { t } = useI18n();
  const beforeSide = usePresentationImage(sessionId, before, t('investigationReader.phase.baseline'));
  const afterSide = usePresentationImage(sessionId, after, t('investigationReader.phase.variant'));
  const diffSide = usePresentationImage(sessionId, diff, t('app.imageCompare.diff'));
  const restoredSide = usePresentationImage(sessionId, restored, t('investigationReader.phase.restored'));
  return (
    <ImageCompare
      title={t('investigationReader.compareTitle')}
      before={beforeSide}
      after={afterSide}
      diff={diff ? diffSide : undefined}
      restored={restored ? restoredSide : undefined}
    />
  );
}

function MeasurementFigure({ measurement }: { measurement: ExperimentMeasurement }) {
  const { t, language } = useI18n();
  const chart = measurementChart(measurement, {
    phase: (phase) => t(`investigationReader.phase.${phase}`),
    frameTiming: t('investigationReader.measurement.frame_timing'),
    event: (eventId) => t('investigationReader.measurement.event', { eventId }),
    counter: (eventId, counterId) => t('investigationReader.measurement.counter', { eventId, counterId }),
  });
  const scale = valueScale(measurement.unit, chart.values);
  const title =
    measurement.method === 'frame_timing'
      ? t('investigationReader.measurement.median')
      : t(`investigationReader.measurement.${measurement.method}`);
  return (
    <div className="investigation-measurement">
      <p className="investigation-measurement-title">{title}</p>
      <BarChart
        title={title}
        categoryHeader={t('investigationReader.measurement.category')}
        categories={chart.categories}
        series={chart.series}
        plotLimit={chart.plotted}
        format={{
          value: (value) => formatScaled(language, value, scale),
          tick: (value) => formatScaled(language, value, scale, { unitless: true }),
          unit: scaleUnitLabel(language, scale),
        }}
      />
      {chart.plotted < chart.categories.length && (
        <p className="investigation-reader-note">
          {t('investigationReader.measurement.topRows', { shown: chart.plotted, total: chart.categories.length })}
        </p>
      )}
    </div>
  );
}

/**
 * One experiment as its receipts show it: the five signed steps, a note when a closed experiment is short of a step,
 * the before-and-after comparison and the measured bars. Every value comes from main's figure, none from the record's
 * prose.
 */
export function ExperimentFigureView({
  sessionId,
  experiment,
  figure,
}: {
  sessionId: string;
  experiment: ExperimentRecord;
  figure: ExperimentFigure;
}) {
  const { t } = useI18n();
  const progress = experimentProgress(experiment.status, figure.phases);
  const images = experimentImageSet(figure.images);
  return (
    <div className="investigation-experiment-figure">
      <ExperimentPhaseStrip phases={figure.phases} />
      {progress !== 'complete' && (
        <p className="investigation-reader-note" role="note">
          {t(
            progress === 'running'
              ? 'investigationReader.experimentRunning'
              : 'investigationReader.experimentIncomplete',
          )}
        </p>
      )}
      {figure.unreadableReceipts > 0 && (
        <p className="investigation-reader-note" role="note">
          {t('investigationReader.receiptsUnreadable', { count: figure.unreadableReceipts })}
        </p>
      )}
      {images.before && images.after && (
        <ExperimentCompare
          sessionId={sessionId}
          before={images.before}
          after={images.after}
          diff={images.diff}
          restored={images.restored}
        />
      )}
      {figure.measurement && <MeasurementFigure measurement={figure.measurement} />}
      <EvidenceImages sessionId={sessionId} images={images.rest} unreadable={0} />
    </div>
  );
}
