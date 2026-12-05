import { useState, type ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { formatChange, formatScaled, valueScale } from '../../lib/valueFormat';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { ImageCompare } from '../../ui/ImageCompare';
import { Skeleton } from '../../ui/Skeleton';
import { FailureAlert } from '../FailureAlert';
import { DeveloperReportExportStatus } from './DeveloperReportExportStatus';
import { useInvestigationReader } from './investigationReaderContext';
import { useDeveloperReportExport } from './useDeveloperReportExport';
import { useFigureImage } from './useFigureImage';
import { useInvestigationResultCard } from './useInvestigationResultCard';
import {
  reportLinkMarkdown,
  useVisualReportRequest,
  type VisualReportRequest,
  type VisualReportSendOutcome,
} from './visualReportRequestContext';
import type { CardHeadline, ResultCardModel } from './resultCardModel';
import type { FigureImage } from '@shared/types/investigationFigures';
import './InvestigationResultCard.css';

export interface ResultCardLink {
  href: string;
  record: { artifactId: string; contentHash: string };
  label: string;
}

function CardCompare({ sessionId, before, after }: { sessionId: string; before: FigureImage; after: FigureImage }) {
  const { t } = useI18n();
  const beforeSide = useFigureImage(sessionId, before, t('investigationReader.phase.baseline'));
  const afterSide = useFigureImage(sessionId, after, t('investigationReader.phase.variant'));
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

type GenerateState = { status: 'sending' } | { status: 'failed'; reason: unknown } | null;

const failureOf = (outcome: VisualReportSendOutcome | undefined): GenerateState =>
  outcome && (outcome.status === 'rejected' || outcome.status === 'unknown')
    ? { status: 'failed', reason: outcome.error || outcome.status }
    : null;

/** The card's way to ask the current Agent for a visual report, and why it cannot right now. */
function useGenerateAction(request: VisualReportRequest | null, sessionId: string, title: string, href: string) {
  const { t } = useI18n();
  const [state, setState] = useState<GenerateState>(null);
  const run = async () => {
    if (!request || request.unavailable || state?.status === 'sending') return;
    setState({ status: 'sending' });
    const prompt = t('investigationReader.card.generatePrompt', { report: reportLinkMarkdown(title, href) });
    try {
      setState(failureOf(await request.send(sessionId, prompt)));
    } catch (reason) {
      setState({ status: 'failed', reason });
    }
  };
  return { state, run };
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
  open: () => void;
}) {
  const { t } = useI18n();
  const exporter = useDeveloperReportExport({
    sessionId,
    artifactId: link.record.artifactId,
    expectedHash: link.record.contentHash,
  });
  const visualRequest = useVisualReportRequest();
  const generate = useGenerateAction(visualRequest, sessionId, model.title || link.label, link.href);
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
      {model.compare ? (
        <CardCompare sessionId={sessionId} before={model.compare.before} after={model.compare.after} />
      ) : null}
      {model.headline ? <CardHeadlineLine headline={model.headline} /> : null}
      <div className="investigation-result-card-actions">
        <Button size="sm" aria-haspopup="dialog" data-record-open={link.href} onClick={open}>
          {t('investigationReader.card.openReport')}
        </Button>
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
        {visualRequest ? (
          <Button
            size="sm"
            variant="ghost"
            loading={generate.state?.status === 'sending'}
            disabled={Boolean(visualRequest.unavailable) || generate.state?.status === 'sending'}
            onClick={() => void generate.run()}
          >
            {t('investigationReader.card.generateVisualReport')}
          </Button>
        ) : null}
      </div>
      {visualRequest?.unavailable === 'planning' ? (
        <div className="investigation-result-card-note">{t('investigationReader.card.generateNeedsGeneral')}</div>
      ) : null}
      <DeveloperReportExportStatus exporter={exporter} />
      {generate.state?.status === 'failed' ? (
        <FailureAlert reason={generate.state.reason} contextKey="investigationReader.card.generateFailed" />
      ) : null}
    </CardFrame>
  );
}

/**
 * A report link that stands alone in a finished answer, as the report's card: title, the Mission and how far its
 * claims were verified, the first before-and-after pair and measured headline, and the actions to open it, export its
 * technical report and ask for a visual report. A link to any other record, one that cannot be read, or one outside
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
  const open = () =>
    openRecord({
      sessionId,
      ...link.record,
      known: { title: state.model.title, kind: 'report' },
      // A remounted transcript row replaces the card; focus returns to whichever card opens this version then.
      refocusSelector: `button[data-record-open="${CSS.escape(link.href)}"]`,
    });
  return <ReadyCard link={link} sessionId={sessionId} model={state.model} open={open} />;
}
