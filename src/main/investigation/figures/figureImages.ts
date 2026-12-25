import { isToolImageUri, toolImageUriHash } from '@shared/types/sessionArtifact';
import { bareInvestigationHash } from '@shared/types/renderdocInvestigation';
import { toolReceiptImageRefs } from '../../sessions/artifacts/ToolReceiptImages';
import type { EvidenceFigure, FigureImage, MeasuredPhase } from '@shared/types/investigationFigures';
import type { EvidenceRecord, ExperimentRecord } from '@shared/types/renderdocInvestigation';
import type { SessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';

type ImageRef = { uri: string; hash: string };

/** The images an Evidence record cites: tool images named directly and those its cited tool results list. */
export function evidenceImageRefs(
  resolver: SessionArtifactResolver,
  owner: string,
  evidence: EvidenceRecord,
): { images: ImageRef[]; unreadableRefs: number } {
  const images = new Map<string, string>();
  let unreadableRefs = 0;
  for (const ref of evidence.artifactRefs) {
    if (isToolImageUri(ref.uri)) {
      images.set(ref.uri, bareInvestigationHash(ref.expectedHash));
      continue;
    }
    try {
      for (const image of toolReceiptImageRefs(resolver, owner, ref.uri))
        images.set(image.uri, bareInvestigationHash(image.hash));
    } catch {
      unreadableRefs += 1;
    }
  }
  return { images: [...images].map(([uri, hash]) => ({ uri, hash })), unreadableRefs };
}

export function evidenceFigure(
  resolver: SessionArtifactResolver,
  owner: string,
  evidence: EvidenceRecord,
): EvidenceFigure {
  const { images, unreadableRefs } = evidenceImageRefs(resolver, owner, evidence);
  return {
    evidenceId: evidence.evidenceId,
    images: images.map((image) => figureImage(image, null, null)),
    unreadableRefs,
  };
}

/**
 * An experiment's images: the tool images its visualValidation names, which carry their role, and those its own
 * Evidence cites. A phase is given only where the bytes equal a signed image measurement; text in the record never
 * labels a phase.
 */
export function experimentImages(
  experiment: ExperimentRecord,
  ownedEvidenceImages: readonly ImageRef[],
  measuredImages: ReadonlyMap<string, MeasuredPhase>,
): FigureImage[] {
  const images = new Map<string, FigureImage>();
  const visual = experiment.visualValidation ?? {};
  for (const role of ['before', 'after', 'diff'] as const) {
    const uri = visual[role];
    const hash = uri ? toolImageUriHash(uri) : null;
    if (uri && hash && !images.has(uri)) images.set(uri, figureImage({ uri, hash }, measuredImages.get(hash), role));
  }
  for (const image of ownedEvidenceImages) {
    if (!images.has(image.uri)) images.set(image.uri, figureImage(image, measuredImages.get(image.hash), null));
  }
  return [...images.values()];
}

function figureImage(
  image: ImageRef,
  phase: MeasuredPhase | null | undefined,
  visualRole: FigureImage['visualRole'],
): FigureImage {
  return { uri: image.uri, expectedHash: `sha256:${image.hash}`, phase: phase ?? null, visualRole };
}
