import { useMemo, type ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { formatChange, formatScaled, valueScale } from '../../lib/valueFormat';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { ImageCompare } from '../../ui/ImageCompare';
import { Skeleton } from '../../ui/Skeleton';
import { FailureAlert } from '../FailureAlert';
import { PresentationSurfaceContext, type PresentationSurface } from '../presentation/presentationSurface';
import { SurfaceRenderer } from '../presentation/SurfaceRenderer';
import { usePresentationImage } from '../presentation/usePresentationImage';
import { DEVELOPER_REPORT_EXPORT, FileExportStatus } from './FileExportStatus';
import { useInvestigationReader } from './investigationReaderContext';
import { useDeveloperReportExport } from './useFileExport';
import { useGenerateVisualReport } from './useGenerateVisualReport';
import { useInvestigationResultCard } from './useInvestigationResultCard';
import type { CardHeadline, ResultCardModel } from './resultCardModel';
import type { AnswerPair } from '../Markdown/markdownRecordLink';
import './InvestigationResultCard.css';

export interface ResultCardLink {
  href: string;
  record: { artifactId: string; contentHash: string };
  label: string;
}

function CardCompare({
  sessionId,
  before,
  after,
  diff,
  restored,
}: { sessionId: string } & NonNullable<ResultCardModel['compare']>) {
  const { t } = useI18n();
  const beforeSide = usePresentationImage(sessionId, before, t('investigationReader.phase.baseline'));
  const afterSide = usePresentationImage(sessionId, after, t('investigationReader.phase.variant'));
  const diffSide = usePresentationImage(sessionId, diff, t('app.imageCompare.diff'));
  const restoredSide = usePresentationImage(sessionId, restored, t('app.imageCompare.restored'));
  return (
    <ImageCompare
      diff={diff ? diffSide : undefined}
      restored={restored ? restoredSide : undefined}
      className="investigation-result-card-compare"
      title={t('investigationReader.compareTitle')}
      before={beforeSide}
      after={afterSide}
    />
  );
}

/** The measured headline: the two figures in one shared unit, then the relative change. */
function CardHeadlineLine({ headline }: { headline: CardHeadline }) {
  const { t, language } = useI18n();
  const scale = valueScale(headline.unit, [headline.baseline, headline.variant]);
  const label =
    headline.method === 'frame_timing'
      ? t('investigationReader.card.medianFrameTime')
      : t('investigationReader.card.drawTotal', { count: headline.draws ?? 0 });
  const change = formatChange(language, headline.baseline, headline.variant);
  return (
    <div className="investigation-result-card-headline">
      <span className="investigation-result-card-headline-label">{label}</span>
      <span className="investigation-result-card-headline-values">
        {t('investigationReader.card.baselineToVariant', {
          baseline: formatScaled(language, headline.baseline, scale),
          variant: formatScaled(language, headline.variant, scale),
        })}
      </span>
      {change ? <span className="investigation-result-card-headline-change">{change}</span> : null}
    </div>
  );
}

/** The visual report's highlights in the card: headline numbers, interactive image comparisons, a chart; no actions. */
function CardHighlights({ sessionId, visual }: { sessionId: string; visual: NonNullable<ResultCardModel['visual']> }) {
  const surface = useMemo<PresentationSurface>(() => ({ sessionId, mode: 'card' }), [sessionId]);
  return (
    <div className="investigation-result-card-highlights">
      <PresentationSurfaceContext.Provider value={surface}>
        <SurfaceRenderer view={visual.surface} only={visual.highlights} />
      </PresentationSurfaceContext.Provider>
    </div>
  );
}

/** The card shell: its head row carries the kind on the left and, once read, the Mission and verification on the right. */
function CardFrame({ title, tags, children }: { title: string; tags?: ReactNode; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <section className="investigation-result-card" aria-label={title} data-testid="investigation-result-card">
      <div className="investigation-result-card-head">
        <span className="investigation-result-card-kind">
          <Icon name="artifact" size={14} />
          {t('control.rightRail.artifacts.kind.report')}
        </span>
        {tags ? <span className="investigation-result-card-tags">{tags}</span> : null}
      </div>
      {children}
    </section>
  );
}

function ReadyCard({
  link,
  sessionId,
  model,
  open,
}: {
  link: ResultCardLink;
  sessionId: string;
  model: ResultCardModel;
  open: (page: 'review' | 'visual') => void;
}) {
  const { t } = useI18n();
  const exporter = useDeveloperReportExport({
    sessionId,
    artifactId: link.record.artifactId,
    expectedHash: link.record.contentHash,
  });
  const generate = useGenerateVisualReport(sessionId, { title: model.title || link.label, href: link.href });
  const highlighted = model.visual?.highlights.length ? model.visual : null;
  return (
    <CardFrame
      title={model.title || link.label}
      tags={
        <>
          <Badge variant="outline">{t(`control.rightRail.artifacts.mission.${model.mission}`)}</Badge>
          {model.verification.map(({ level, count }) => (
            <Badge key={level} variant="outline">
              {t('investigationReader.card.verificationCount', {
                level: t(`investigationReader.report.verification.${level}`),
                count,
              })}
            </Badge>
          ))}
        </>
      }
    >
      <div className="investigation-result-card-title">{model.title || link.label}</div>
      {highlighted ? <CardHighlights sessionId={sessionId} visual={highlighted} /> : null}
      {!highlighted && model.compare ? <CardCompare sessionId={sessionId} {...model.compare} /> : null}
      {!highlighted && model.headline ? <CardHeadlineLine headline={model.headline} /> : null}
      <div className="investigation-result-card-actions">
        <Button
          size="sm"
          variant="primary"
          aria-haspopup="dialog"
          data-record-open={link.href}
          onClick={() => open('review')}
        >
          {t('investigationReader.card.openReport')}
        </Button>
        {model.visual ? (
          <Button
            size="sm"
            variant="ghost"
            aria-haspopup="dialog"
            data-record-open-visual={link.href}
            onClick={() => open('visual')}
          >
            {t('investigationReader.card.openVisualReport')}
          </Button>
        ) : null}
        {exporter.available ? (
          <Button
            size="sm"
            variant="ghost"
            loading={exporter.busy}
            disabled={exporter.busy}
            onClick={() => void exporter.run()}
          >
            <Icon name="download" size={14} />
            {t('investigationReader.exportDeveloperReport')}
          </Button>
        ) : null}
        {generate.available && !model.visual ? (
          <Button
            size="sm"
            variant="ghost"
            data-testid="investigation-result-card-generate"
            loading={generate.sending}
            disabled={Boolean(generate.unavailable) || generate.sending}
            onClick={() => void generate.run()}
          >
            <Icon name="spark" size={14} />
            {t('investigationReader.card.generateVisualReport')}
          </Button>
        ) : null}
      </div>
      {generate.unavailable === 'planning' && !model.visual ? (
        <div className="investigation-result-card-note">{t('investigationReader.card.generateNeedsGeneral')}</div>
      ) : null}
      <FileExportStatus exporter={exporter} messages={DEVELOPER_REPORT_EXPORT} />
      {generate.failure !== undefined ? (
        <FailureAlert reason={generate.failure} contextKey="investigationReader.card.generateFailed" />
      ) : null}
    </CardFrame>
  );
}

/**
 * A report link that stands alone in a finished answer, as the report's card: title, the Mission and how far its
 * claims were verified, then its visual report's highlights, or without one the first before-and-after pair and measured
 * headline; and the actions to open it (or its visual report), export its technical report and ask for a visual
 * report. A link to any other record, one that cannot be read, or one outside
 * the workbench stays the chip `fallback` renders.
 */
export function InvestigationResultCard({
  link,
  sessionId,
  fallback,
  comparisons,
}: {
  link: ResultCardLink;
  sessionId: string;
  fallback: ReactNode;
  comparisons: readonly AnswerPair[];
}) {
  const openRecord = useInvestigationReader();
  const state = useInvestigationResultCard({
    sessionId,
    artifactId: link.record.artifactId,
    expectedHash: link.record.contentHash,
  });
  if (!openRecord || state.status === 'chip') return <>{fallback}</>;
  if (state.status === 'loading')
    return (
      <CardFrame title={link.label}>
        <div className="investigation-result-card-title">{link.label}</div>
        <Skeleton count={2} />
      </CardFrame>
    );
  const open = (page: 'review' | 'visual') =>
    openRecord({
      sessionId,
      ...link.record,
      known: { title: state.model.title, kind: 'report' },
      page,
      // A remounted transcript row replaces the card; focus returns to whichever card opens this version then.
      refocusSelector: `button[${page === 'visual' ? 'data-record-open-visual' : 'data-record-open'}="${CSS.escape(link.href)}"]`,
    });
  const { compare } = state.model;
  const alreadyShown =
    compare &&
    !compare.diff &&
    !compare.restored &&
    comparisons.some(
      (pair) =>
        pair.before.expectedHash === compare.before.expectedHash &&
        pair.after.expectedHash === compare.after.expectedHash,
    );
  return (
    <ReadyCard
      link={link}
      sessionId={sessionId}
      model={alreadyShown ? { ...state.model, compare: null } : state.model}
      open={open}
    />
  );
}
