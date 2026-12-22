import { SessionArtifactError } from '../sessions/artifacts/sessionArtifactContract';
import { artifactPage, type SessionArtifactPage } from '../sessions/artifacts/sessionArtifactPage';
import { InvestigationError } from './investigationErrors';
import type {
  ClaimCitation,
  ClaimRecord,
  ClaimSet,
  InvestigationArtifactKind,
  InvestigationRecord,
} from '@shared/types/renderdocInvestigation';
import type { SurfaceEchoLine } from '@shared/types/surfaceSpec';
import type { InvestigationLookup } from './investigationInvariants';
import type { SessionArtifactLoad, SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';

/** A reviewer receives each cited excerpt up to this many bytes. */
export const CITED_EXCERPT_BYTES = 4_096;

const ECHO_CHARS = 100;

export const citationLabel = (citation: ClaimCitation): string =>
  `${citation.uri}${citation.textPointer ? ` ${citation.textPointer}` : ''} lines ${citation.lineStart}-${citation.lineEnd}`;

/** The cited lines, in the view artifact_read shows: JSON decoded, started at the pointer. */
export function citedLines(
  artifact: SessionArtifactLoad,
  citation: ClaimCitation,
  maxBytes: number,
): SessionArtifactPage {
  return artifactPage(artifact, {
    decodeJson: true,
    ...(citation.textPointer === undefined ? {} : { textPointer: citation.textPointer }),
    offset: citation.lineStart,
    limit: citation.lineEnd - citation.lineStart + 1,
    maxBytes,
  });
}

/** The Claims a record holds: a Claim itself, or a ClaimSet's items. */
export function claimsOf(kind: InvestigationArtifactKind, record: InvestigationRecord): ClaimRecord[] {
  if (kind === 'claim') return [record as ClaimRecord];
  return kind === 'claim_set' ? (record as ClaimSet).items : [];
}

function citedLine(line: string | undefined): string {
  const text = (line ?? '').trim();
  return JSON.stringify(text.length > ECHO_CHARS ? `${text.slice(0, ECHO_CHARS)}…` : text);
}

/**
 * Newly written Claims may cite the lines of a raw artifact they rest on. Each citation names an artifact of the
 * Claim's own Evidence, whose hash pins the bytes, and lines that exist there. Returns the first and last cited line of
 * each, for the writer to check against what it meant. Only writes call this; the bytes behind a hash never change.
 */
export function assertClaimCitations(
  resolver: SessionArtifactResolver,
  sessionId: string,
  claims: readonly ClaimRecord[],
  lookup: InvestigationLookup,
): SurfaceEchoLine[] {
  const refuse = (claim: ClaimRecord, reason: string) =>
    new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `claim ${claim.claimId} citation ${reason}`, {
      invariantId: 'S-CTX-01',
      details: { claimId: claim.claimId },
    });
  return claims.flatMap((claim) => {
    const hashes = new Map(
      (claim.evidenceIds ?? [])
        .flatMap((id) => lookup.getEvidence(id)?.artifactRefs ?? [])
        .map((ref) => [ref.uri, ref.expectedHash]),
    );
    return (claim.citations ?? []).map((citation, index) => {
      const label = citationLabel(citation);
      const hash = hashes.get(citation.uri);
      if (!hash) throw refuse(claim, `${label}: the uri is not in artifactRefs of any Evidence its evidenceIds name.`);
      let read: SessionArtifactPage;
      try {
        const artifact = resolver.loadSync(sessionId, citation.uri, { expectedHash: hash });
        read = citedLines(artifact, citation, Number.MAX_SAFE_INTEGER);
      } catch (error) {
        if (!(error instanceof SessionArtifactError)) throw error;
        throw refuse(claim, `${label}: ${error.message}`);
      }
      const total = read.totalLines ?? 0;
      if (read.text === undefined || citation.lineEnd > total)
        throw refuse(claim, `${label}: ${total ? `the text there has ${total} lines` : 'an image has no lines'}.`);
      const lines = read.text.replace(/\n$/u, '').split('\n');
      return {
        path: `${claim.claimId}/citations/${index}`,
        label: `lines ${citation.lineStart}-${citation.lineEnd}`,
        value: `${citedLine(lines[0])} … ${citedLine(lines.at(-1))}`,
        source: citation.uri,
      };
    });
  });
}
