import {
  investigationArtifactService,
  type InvestigationArtifactService,
} from '../../investigation/InvestigationArtifactService';
import { reviewRequiredMaterial } from '../../investigation/reviewEvidenceClosure';
import {
  sessionArtifactResolver,
  type SessionArtifactResolver,
} from '../../sessions/artifacts/SessionArtifactResolver';
import {
  delegatedArtifactReferences,
  recordDelegatedContentRead,
} from '../../sessions/artifacts/DelegatedArtifactAccess';

/** One preloaded item larger than this is listed for the reviewer to read instead. */
export const REVIEW_PRELOAD_ITEM_BYTES = 32_000;
/** The preload as a whole stops growing here; the rest is listed. */
export const REVIEW_PRELOAD_TOTAL_BYTES = 128_000;

/**
 * An independent review needs the current text of what the closing check requires it to have read: the cited Claims,
 * Evidence, Experiments with their signed receipts, and the open Challenges. The runtime puts that text into the
 * reviewer's first message and records each item as read, as a read through investigation_read or artifact_read would
 * be. Items past the size limits are listed by URI and count only once the reviewer reads them.
 */
export function preloadReviewMaterial(
  childSessionId: string,
  ownerSessionId: string,
  deps: { service: InvestigationArtifactService; resolver: SessionArtifactResolver } = {
    service: investigationArtifactService,
    resolver: sessionArtifactResolver,
  },
): string {
  const granted = new Map((delegatedArtifactReferences(childSessionId) ?? []).map((ref) => [ref.uri, ref.hash]));
  const material = reviewRequiredMaterial(deps.service, ownerSessionId, [...granted.keys()]);
  if (!material.length) return '';
  const blocks: string[] = [];
  const listed: string[] = [];
  let total = 0;
  for (const uri of material) {
    const result = deps.resolver.read(ownerSessionId, uri, {
      maxBytes: REVIEW_PRELOAD_ITEM_BYTES,
      expectedHash: granted.get(uri),
      decodeJson: true,
    });
    const text = result.text ?? '';
    if (!text || result.next || result.truncated || total + result.bytes > REVIEW_PRELOAD_TOTAL_BYTES) {
      listed.push(uri);
      continue;
    }
    total += result.bytes;
    blocks.push(`--- ${uri} sha256=${result.hash}\n${text}`);
    recordDelegatedContentRead(childSessionId, uri, result.hash);
  }
  const included = blocks.length
    ? `Review material, current versions, already counted as read (${blocks.length}):\n${blocks.join('\n')}\n--- end of review material\n`
    : '';
  const rest = listed.length
    ? `Review material not included for size; read each before judging it:\n${listed.join('\n')}\n`
    : '';
  return included + rest;
}
