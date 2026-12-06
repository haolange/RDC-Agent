import { bareInvestigationHash } from '@shared/types/renderdocInvestigation';
import { figuresOf, type FigureSources } from '../figures/investigationFigures';
import { resolveReport } from '../reportResolution';
import { BindingError } from './evidencePointer';
import type { ExperimentFigure } from '@shared/types/investigationFigures';
import type { ImageBinding } from '@shared/types/surfaceSpec';
import type { PresentationImage } from '@shared/types/presentationBlocks';
import type {
  ClaimRecord,
  EvidenceRecord,
  ExperimentRecord,
  InvestigationReport,
  WorldState,
} from '@shared/types/renderdocInvestigation';
import type { InvestigationLookup } from '../investigationInvariants';

/** What a visual report may bind: the records a report version names and the figures main derives from them. */
export interface BindingClosure {
  sessionId: string;
  sources: FigureSources;
  claims: ReadonlyMap<string, ClaimRecord>;
  evidence: ReadonlyMap<string, EvidenceRecord>;
  experiments: ReadonlyMap<string, { record: ExperimentRecord; figure: ExperimentFigure }>;
  /** Receipted images of the closure, by URI, with their bare sha256. */
  images: ReadonlyMap<string, string>;
  /** The session's world states, for the captures a claim belongs to. */
  worldState(worldStateId: string): WorldState | null;
}

/**
 * The binding closure of one report version as the session holds it now: the report's claims, evidence and
 * experiments (a record that no longer resolves is simply not bindable), their figures, and the images those cite.
 */
export function reportClosure(
  sessionId: string,
  sources: FigureSources,
  lookup: InvestigationLookup,
  report: InvestigationReport,
): BindingClosure {
  const resolved = resolveReport(lookup, report);
  const figures = figuresOf(sources, sessionId, resolved);
  const figureById = new Map(figures.experiments.map((figure) => [figure.experimentId, figure]));
  const images = new Map<string, string>();
  for (const image of [...figures.experiments, ...figures.evidence].flatMap((figure) => figure.images))
    images.set(image.uri, bareInvestigationHash(image.expectedHash));
  return {
    sessionId,
    sources,
    claims: new Map(resolved.claims.map((claim) => [claim.claimId, claim])),
    evidence: new Map(resolved.evidence.map((item) => [item.evidenceId, item])),
    experiments: new Map(
      resolved.experiments.flatMap((record) => {
        const figure = figureById.get(record.experimentId);
        return figure ? [[record.experimentId, { record, figure }] as const] : [];
      }),
    ),
    images,
    worldState: (worldStateId) => lookup.getWorldState(worldStateId),
  };
}

/** A claim of the closure; any other claim id does not bind. */
export function closureClaim(closure: BindingClosure, claimId: string): ClaimRecord {
  const claim = closure.claims.get(claimId);
  if (!claim) throw new BindingError(`claim ${claimId} is not one of the report's claims`);
  return claim;
}

/** An Evidence record of the closure; any other evidence id does not bind. */
export function closureEvidence(closure: BindingClosure, evidenceId: string): EvidenceRecord {
  const evidence = closure.evidence.get(evidenceId);
  if (!evidence) throw new BindingError(`evidence ${evidenceId} is not in the report's closure`);
  return evidence;
}

/** A receipted image of the closure, as the bytes its records cite. */
export function closureImage(closure: BindingClosure, binding: ImageBinding): PresentationImage {
  const hash = closure.images.get(binding.uri);
  if (hash === undefined) throw new BindingError(`${binding.uri} is not an image the report's evidence cites`);
  if (hash !== bareInvestigationHash(binding.expectedHash))
    throw new BindingError(`${binding.uri} is cited with sha256:${hash}, not ${binding.expectedHash}`);
  return { uri: binding.uri, expectedHash: `sha256:${hash}` };
}
