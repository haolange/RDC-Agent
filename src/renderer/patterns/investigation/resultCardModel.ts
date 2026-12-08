import { VERIFICATION_LEVELS } from '@shared/types/renderdocInvestigation';
import { measurementHeadline, type MeasurementHeadline } from '@shared/utils/measurementHeadline';
import { experimentImageSet } from './experimentFigureModel';
import type { FigureImage, MeasurementMethod, MeasurementUnit } from '@shared/types/investigationFigures';
import type { VisualReportView } from '@shared/types/investigationVisualReport';
import type {
  ClaimRecord,
  InvestigationMission,
  InvestigationReadIpcResult,
  InvestigationReport,
} from '@shared/types/renderdocInvestigation';

export interface VerificationTally {
  level: ClaimRecord['verification'];
  count: number;
}

export interface CardHeadline extends MeasurementHeadline {
  method: Exclude<MeasurementMethod, 'counters'>;
  unit: MeasurementUnit;
}

/** What a report's card shows: never its conclusion, which the answer around the card already states. */
export interface ResultCardModel {
  title: string;
  mission: InvestigationMission;
  /** How many of the report's claims reached each verification level, strongest last as the levels are ordered. */
  verification: VerificationTally[];
  /** Number of checks explicitly waived by the user (strictly separate from verified counts). */
  waivedCount: number;
  /** The first experiment, in the report's order, whose figure pairs a before and an after image. */
  compare: { before: FigureImage; after: FigureImage } | null;
  /** The first experiment, in the report's order, whose measurement reduces to one baseline and one variant figure. */
  headline: CardHeadline | null;
  /**
   * The report's visual report. Its highlights, when it names any, stand in the card instead of the comparison and
   * headline above; without them those stay, and the card offers to open it.
   */
  visual: Pick<VisualReportView, 'surface' | 'highlights'> | null;
}

/** The card of a readable report; anything else (another kind, a failed or degraded read) keeps its chip. */
export function resultCardModel(result: InvestigationReadIpcResult): ResultCardModel | null {
  const { manifest, resolvedReport } = result;
  if (!result.ok || result.status !== 'ready' || manifest?.kind !== 'report' || !resolvedReport) return null;
  const figures = new Map(result.figures?.experiments.map((figure) => [figure.experimentId, figure]));
  const ordered = resolvedReport.experiments.flatMap((experiment) => {
    const figure = figures.get(experiment.experimentId);
    return figure ? [figure] : [];
  });

  let compare: ResultCardModel['compare'] = null;
  let headline: CardHeadline | null = null;
  for (const figure of ordered) {
    if (!compare) {
      const { before, after } = experimentImageSet(figure.images);
      if (before && after) compare = { before, after };
    }
    const measurement = figure.measurement;
    if (!headline && measurement && measurement.method !== 'counters') {
      const pair = measurementHeadline(measurement);
      if (pair) headline = { ...pair, method: measurement.method, unit: measurement.unit };
    }
  }

  const counts = new Map<ClaimRecord['verification'], number>();
  for (const claim of resolvedReport.claims) counts.set(claim.verification, (counts.get(claim.verification) ?? 0) + 1);
  const waivedCount = (result.record as InvestigationReport | undefined)?.waivedChecks?.length ?? 0;
  return {
    title: manifest.title,
    mission: manifest.mission,
    verification: VERIFICATION_LEVELS.flatMap((level) => {
      const count = counts.get(level);
      return count ? [{ level, count }] : [];
    }),
    waivedCount,
    compare,
    headline,
    visual: result.visualReport
      ? { surface: result.visualReport.surface, highlights: result.visualReport.highlights }
      : null,
  };
}
