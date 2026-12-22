import {
  investigationArtifactService,
  type InvestigationArtifactService,
} from '../../investigation/InvestigationArtifactService';
import { reviewRequiredMaterial } from '../../investigation/reviewEvidenceClosure';
import { CITED_EXCERPT_BYTES, citationLabel, citedLines } from '../../investigation/claimCitations';
import { artifactPage } from '../../sessions/artifacts/sessionArtifactPage';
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
 * be. Items past the size limits are listed by URI and count only once the reviewer reads them. The raw lines those
 * Claims cite follow as excerpts; an excerpt is not a read of its whole artifact, so none is recorded.
 */
export async function preloadReviewMaterial(
  childSessionId: string,
  ownerSessionId: string,
  deps: { service: InvestigationArtifactService; resolver: SessionArtifactResolver } = {
    service: investigationArtifactService,
    resolver: sessionArtifactResolver,
  },
): Promise<string> {
  const granted = new Map((delegatedArtifactReferences(childSessionId) ?? []).map((ref) => [ref.uri, ref.hash]));
  const material = reviewRequiredMaterial(await deps.service.snapshot(ownerSessionId), [...granted.keys()]);
  if (!material.uris.length) return '';
  const blocks: string[] = [];
  const listed: string[] = [];
  let total = 0;
  for (const uri of material.uris) {
    const artifact = await deps.resolver.load(ownerSessionId, uri, { expectedHash: granted.get(uri) });
    const result = artifactPage(artifact, { maxBytes: REVIEW_PRELOAD_ITEM_BYTES, decodeJson: true });
    const text = result.text ?? '';
    if (!text || result.next || result.truncated || total + result.bytes > REVIEW_PRELOAD_TOTAL_BYTES) {
      listed.push(uri);
      continue;
    }
    total += result.bytes;
    blocks.push(`--- ${uri} sha256=${result.hash}\n${text}`);
    recordDelegatedContentRead(childSessionId, uri, result.hash);
  }
  const excerpts: string[] = [];
  for (const citation of material.citations) {
    const hash = granted.get(citation.uri);
    if (!hash || total >= REVIEW_PRELOAD_TOTAL_BYTES) continue;
    const artifact = await deps.resolver.load(ownerSessionId, citation.uri, { expectedHash: hash });
    const read = citedLines(artifact, citation, CITED_EXCERPT_BYTES);
    const text = read.text ?? '';
    total += Buffer.byteLength(text, 'utf8');
    const cut = read.next && read.next.offset <= citation.lineEnd ? `; cut at line ${read.next.offset}` : '';
    excerpts.push(`--- ${citationLabel(citation)} sha256=${read.hash}${cut}\n${text}`);
  }
  const included = blocks.length
    ? `Review material, current versions, already counted as read (${blocks.length}):\n${blocks.join('\n')}\n--- end of review material\n`
    : '';
  const rest = listed.length
    ? `Review material not included for size; read each before judging it:\n${listed.join('\n')}\n`
    : '';
  const cited = excerpts.length
    ? `Raw lines the claims cite, excerpts of larger artifacts (${excerpts.length}):\n${excerpts.join('\n')}\n--- end of cited lines\n`
    : '';
  return included + cited + rest;
}
