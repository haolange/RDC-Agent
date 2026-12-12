import type { SessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';
import type { InvestigationArtifactService } from '../../investigation/InvestigationArtifactService';

/**
 * The current hash of a reviewable result, read by the host from its owning session: the bytes the reference names now,
 * and for an investigation record only while it is the live version. Null when the reference names nothing reviewable.
 */
export function currentTaskReviewArtifactHash(
  sessionId: string,
  uri: string,
  resolver: Pick<SessionArtifactResolver, 'read'>,
  investigation: Pick<InvestigationArtifactService, 'list' | 'readRecord'>,
): string | null {
  try {
    const hash = resolver.read(sessionId, uri, { limit: 1 }).hash;
    if (!uri.startsWith('session://investigation/records/')) return hash;
    const entry = investigation.list(sessionId).find((item) => item.contentUri === uri);
    if (!entry || (entry.status !== 'ready' && entry.status !== 'draft')) return null;
    const current = investigation.readRecord(sessionId, entry.artifactId, hash);
    return current.manifest.status === 'ready' || current.manifest.status === 'draft' ? hash : null;
  } catch {
    return null;
  }
}

/**
 * The current reviewable results a reference names when it is not itself one: a record id or an older version of an
 * investigation record resolves to the live version of each record it names. Several records (one id in several kinds)
 * give several candidates; a reference naming no record gives none.
 */
export function currentTaskReviewArtifactUris(
  sessionId: string,
  ref: string,
  investigation: Pick<InvestigationArtifactService, 'list' | 'currentVersion'>,
): string[] {
  try {
    const heads = new Map<string, string>();
    for (const entry of investigation.list(sessionId)) {
      if (entry.artifactId !== ref && entry.contentUri !== ref && entry.recordKey !== ref) continue;
      const head = investigation.currentVersion(sessionId, entry);
      if (head.status === 'ready' || head.status === 'draft') heads.set(head.artifactId, head.contentUri);
    }
    return [...heads.values()];
  } catch {
    return [];
  }
}
