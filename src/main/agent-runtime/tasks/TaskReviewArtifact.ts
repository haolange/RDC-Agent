import type { SessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';
import type { InvestigationSnapshot } from '../../investigation/InvestigationSnapshot';

/** Where a reviewable result's records are read; the store itself in production. */
interface RecordStore {
  snapshot(sessionId: string): Promise<Pick<InvestigationSnapshot, 'list' | 'record' | 'currentVersion'>>;
}

/**
 * The current hash of a reviewable result, read by the host from its owning session: the bytes the reference names now,
 * and for an investigation record only while it is the live version. Null when the reference names nothing reviewable.
 */
export async function currentTaskReviewArtifactHash(
  sessionId: string,
  uri: string,
  resolver: Pick<SessionArtifactResolver, 'read'>,
  investigation: RecordStore,
): Promise<string | null> {
  try {
    const hash = resolver.read(sessionId, uri, { limit: 1 }).hash;
    if (!uri.startsWith('session://investigation/records/')) return hash;
    const snapshot = await investigation.snapshot(sessionId);
    const entry = snapshot.list().find((item) => item.contentUri === uri);
    if (!entry || (entry.status !== 'ready' && entry.status !== 'draft')) return null;
    const current = snapshot.record(entry.artifactId, hash);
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
export async function currentTaskReviewArtifactUris(
  sessionId: string,
  ref: string,
  investigation: RecordStore,
): Promise<string[]> {
  try {
    const heads = new Map<string, string>();
    const snapshot = await investigation.snapshot(sessionId);
    for (const entry of snapshot.list()) {
      if (entry.artifactId !== ref && entry.contentUri !== ref && entry.recordKey !== ref) continue;
      const head = snapshot.currentVersion(entry);
      if (head.status === 'ready' || head.status === 'draft') heads.set(head.artifactId, head.contentUri);
    }
    return [...heads.values()];
  } catch {
    return [];
  }
}
