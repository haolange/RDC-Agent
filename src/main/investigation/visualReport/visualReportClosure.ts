import { bareInvestigationHash } from '@shared/types/renderdocInvestigation';
import { figuresOf, type FigureSources } from '../figures/investigationFigures';
import { resolveReport } from '../reportResolution';
import type { ExperimentFigure } from '@shared/types/investigationFigures';
import type { EvidenceRecord, ExperimentRecord, InvestigationReport } from '@shared/types/renderdocInvestigation';
import type { InvestigationLookup } from '../investigationInvariants';

/** What a visual report may bind: the records a report version names and the figures main derives from them. */
export interface VisualReportClosure {
  sessionId: string;
  sources: FigureSources;
  evidence: ReadonlyMap<string, EvidenceRecord>;
  experiments: ReadonlyMap<string, { record: ExperimentRecord; figure: ExperimentFigure }>;
  /** Receipted images of the closure, by URI, with their bare sha256. */
  images: ReadonlyMap<string, string>;
}

/**
 * The binding closure of one report version as the session holds it now: the report's claims, evidence and
 * experiments (a record that no longer resolves is simply not bindable), their figures, and the images those cite.
 */
export function visualReportClosure(
  sessionId: string,
  sources: FigureSources,
  lookup: InvestigationLookup,
  report: InvestigationReport,
): VisualReportClosure {
  const resolved = resolveReport(lookup, report);
  const figures = figuresOf(sources, sessionId, resolved);
  const figureById = new Map(figures.experiments.map((figure) => [figure.experimentId, figure]));
  const images = new Map<string, string>();
  for (const image of [...figures.experiments, ...figures.evidence].flatMap((figure) => figure.images))
    images.set(image.uri, bareInvestigationHash(image.expectedHash));
  return {
    sessionId,
    sources,
    evidence: new Map(resolved.evidence.map((item) => [item.evidenceId, item])),
    experiments: new Map(
      resolved.experiments.flatMap((record) => {
        const figure = figureById.get(record.experimentId);
        return figure ? [[record.experimentId, { record, figure }] as const] : [];
      }),
    ),
    images,
  };
}
