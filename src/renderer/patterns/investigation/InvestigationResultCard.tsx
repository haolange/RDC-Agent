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
import { usePresentationImage } from '../presentation/usePresentationImage';
import { DEVELOPER_REPORT_EXPORT, FileExportStatus } from './FileExportStatus';
import { useInvestigationReader } from './investigationReaderContext';
import { useDeveloperReportExport } from './useFileExport';
import { useGenerateVisualReport } from './useGenerateVisualReport';
import { useInvestigationResultCard } from './useInvestigationResultCard';
import { VisualReportLead } from './VisualReportDocument';
import type { CardHeadline, ResultCardModel } from './resultCardModel';
import type { FigureImage } from '@shared/types/investigationFigures';
import type { VisualReportSlot } from '@shared/types/investigationVisualReport';
import './InvestigationResultCard.css';

export interface ResultCardLink {
  href: string;
  record: { artifactId: string; contentHash: string };
  label: string;
}

function CardCompare({ sessionId, before, after }: { sessionId: string; before: FigureImage; after: FigureImage }) {
  const { t } = useI18n();
  const beforeSide = usePresentationImage(sessionId, before, t('investigationReader.phase.baseline'));
  const afterSide = usePresentationImage(sessionId, after, t('investigationReader.phase.variant'));
  return (
    <ImageCompare
      variant="thumbnail"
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

/** The visual report's lead in the card: the blocks it opens with, image pairs as thumbnails, no block actions. */
function CardLead({ sessionId, lead }: { sessionId: string; lead: readonly VisualReportSlot[] }) {
  const surface = useMemo<PresentationSurface>(() => ({ sessionId, actions: false, compact: true }), [sessionId]);
  return (
    <div className="investigation-result-card-lead">
      <PresentationSurfaceContext.Provider value={surface}>
        <VisualReportLead slots={lead} />
      </PresentationSurfaceContext.Provider>
    </div>
  );
}

function CardFrame({ title, children }: { title: string; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <section className="investigation-result-card" aria-label={title} data-testid="investigation-result-card">
      <span className="investigation-result-card-kind">
        <Icon name="artifact" size={14} />
        {t('control.rightRail.artifacts.kind.report')}
      </span>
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
  return (
    <CardFrame title={model.title || link.label}>
      <div className="investigation-result-card-title">{model.title || link.label}</div>
      <div className="investigation-result-card-tags">
        <Badge variant="outline">{t(`control.rightRail.artifacts.mission.${model.mission}`)}</Badge>
        {model.verification.map(({ level, count }) => (
          <Badge key={level} variant="outline">
            {t('investigationReader.card.verificationCount', {
              level: t(`investigationReader.report.verification.${level}`),
              count,
            })}
          </Badge>
        ))}
      </div>
      {model.visual ? <CardLead sessionId={sessionId} lead={model.visual.lead} /> : null}
      {!model.visual && model.compare ? (
        <CardCompare sessionId={sessionId} before={model.compare.before} after={model.compare.after} />
      ) : null}
      {!model.visual && model.headline ? <CardHeadlineLine headline={model.headline} /> : null}
      <div className="investigation-result-card-actions">
        <Button size="sm" aria-haspopup="dialog" data-record-open={link.href} onClick={() => open('review')}>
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
 * claims were verified, then its visual report's lead, or without one the first before-and-after pair and measured
 * headline; and the actions to open it (or its visual report), export its technical report and ask for a visual
 * report. A link to any other record, one that cannot be read, or one outside
 * the workbench stays the chip `fallback` renders.
 */
export function InvestigationResultCard({
  link,
  sessionId,
  fallback,
}: {
  link: ResultCardLink;
  sessionId: string;
  fallback: ReactNode;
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
  return <ReadyCard link={link} sessionId={sessionId} model={state.model} open={open} />;
}
