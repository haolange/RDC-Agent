import { bareInvestigationHash } from '@shared/types/renderdocInvestigation';
import { sessionReceiptImages } from '../../sessions/artifacts/ToolReceiptImages';
import { figuresOf, type FigureSources } from '../figures/investigationFigures';
import { readableRecord, resolveReport } from '../reportResolution';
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

export interface ClosureExperiment {
  record: ExperimentRecord;
  figure: ExperimentFigure;
}

/**
 * What a surface may bind: records by id, the figures main derives from them, and receipted images. A record outside
 * the closure, or one that no longer reads, answers null and does not bind.
 */
export interface BindingClosure {
  sessionId: string;
  sources: FigureSources;
  /** Whose records these are, as failures name them: "the report" or "the session". */
  owner: string;
  claim(claimId: string): ClaimRecord | null;
  evidence(evidenceId: string): EvidenceRecord | null;
  experiment(experimentId: string): ClosureExperiment | null;
  /** The bare sha256 of a receipted image of the closure. */
  imageHash(uri: string): string | undefined;
  /** Whether components may point straight into the session's tool results; a report binds them through Evidence. */
  toolOutputs: boolean;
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
  const claims = new Map(resolved.claims.map((claim) => [claim.claimId, claim]));
  const evidence = new Map(resolved.evidence.map((item) => [item.evidenceId, item]));
  const experiments = new Map(
    resolved.experiments.flatMap((record) => {
      const figure = figureById.get(record.experimentId);
      return figure ? [[record.experimentId, { record, figure }] as const] : [];
    }),
  );
  return {
    sessionId,
    sources,
    owner: 'the report',
    claim: (claimId) => claims.get(claimId) ?? null,
    evidence: (evidenceId) => evidence.get(evidenceId) ?? null,
    experiment: (experimentId) => experiments.get(experimentId) ?? null,
    imageHash: (uri) => images.get(uri),
    toolOutputs: false,
    worldState: (worldStateId) => lookup.getWorldState(worldStateId),
  };
}

/**
 * The closure of a chat answer: every current record of the session, each experiment's figure derived when first
 * bound, every image a tool-result receipt of the session lists, and the session's tool results themselves.
 */
export function sessionClosure(sessionId: string, sources: FigureSources, lookup: InvestigationLookup): BindingClosure {
  const figures = new Map<string, ExperimentFigure>();
  let images: ReadonlyMap<string, string> | undefined;
  const experiment = (experimentId: string): ClosureExperiment | null => {
    const [record] = readableRecord(() => lookup.getExperiment(experimentId));
    if (!record) return null;
    let figure = figures.get(experimentId);
    if (!figure) {
      figure = figuresOf(sources, sessionId, { experiments: [record], evidence: [] }).experiments[0]!;
      figures.set(experimentId, figure);
    }
    return { record, figure };
  };
  return {
    sessionId,
    sources,
    owner: 'the session',
    claim: (claimId) => readableRecord(() => lookup.getClaim(claimId))[0] ?? null,
    evidence: (evidenceId) => readableRecord(() => lookup.getEvidence(evidenceId))[0] ?? null,
    experiment,
    imageHash: (uri) => (images ??= sessionReceiptImages(sources.resolver, sessionId)).get(uri),
    toolOutputs: true,
    worldState: (worldStateId) => readableRecord(() => lookup.getWorldState(worldStateId))[0] ?? null,
  };
}

/** A claim of the closure; any other claim id does not bind. */
export function closureClaim(closure: BindingClosure, claimId: string): ClaimRecord {
  const claim = closure.claim(claimId);
  if (!claim) throw new BindingError(`claim ${claimId} is not one of ${closure.owner}'s claims`);
  return claim;
}

/** An Evidence record of the closure; any other evidence id does not bind. */
export function closureEvidence(closure: BindingClosure, evidenceId: string): EvidenceRecord {
  const evidence = closure.evidence(evidenceId);
  if (!evidence) throw new BindingError(`evidence ${evidenceId} is not part of ${closure.owner}`);
  return evidence;
}

/** An experiment of the closure with its figure; any other experiment id does not bind. */
export function closureExperiment(closure: BindingClosure, experimentId: string): ClosureExperiment {
  const entry = closure.experiment(experimentId);
  if (!entry) throw new BindingError(`experiment ${experimentId} is not part of ${closure.owner}`);
  return entry;
}

/** A receipted image of the closure, as the bytes its records cite. */
export function closureImage(closure: BindingClosure, binding: ImageBinding): PresentationImage {
  const hash = closure.imageHash(binding.uri);
  if (hash === undefined) throw new BindingError(`${binding.uri} is not a receipted image of ${closure.owner}`);
  if (hash !== bareInvestigationHash(binding.expectedHash))
    throw new BindingError(`${binding.uri} is cited with sha256:${hash}, not ${binding.expectedHash}`);
  return { uri: binding.uri, expectedHash: `sha256:${hash}` };
}
