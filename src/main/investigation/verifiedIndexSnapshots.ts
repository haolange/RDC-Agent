import { pathIdentity } from '../runtime/fileIdentityMemo';
import { hashesEqual } from './investigationHash';
import { INDEX_URI, type InvestigationIndexDocument, type InvestigationIndexEntry } from './investigationRecordKeys';
import type { VerifiedIndexArtifact } from './investigationReadIntegrity';
import type { InvestigationRecordByType } from './investigationRecordSchemas';
import type { InvestigationMutationReader } from './investigationArtifactMutations';
import type { SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';
import type { InvestigationRecord, InvestigationRecordType } from '@shared/types/renderdocInvestigation';

/**
 * Indexes that passed the full integrity check, kept across calls. One stays valid while the index file and every
 * manifest and body it lists are still the same files. A change made anywhere, this process included, sends the next
 * read back through the full check; the store's own writes also drop the snapshot directly.
 */
export class VerifiedIndexSnapshots {
  private readonly snapshots = new Map<
    string,
    {
      index: InvestigationIndexDocument;
      identities: ReadonlyMap<string, string>;
      verified: ReadonlyMap<string, VerifiedIndexArtifact>;
    }
  >();

  /**
   * Record an index that has just passed the check, with what the check verified and the identity of the index file
   * and of each manifest and body it read. An empty store is cheap to read and is not kept.
   */
  remember(
    sessionId: string,
    index: InvestigationIndexDocument,
    verified: ReadonlyMap<string, VerifiedIndexArtifact>,
    resolver: Pick<SessionArtifactResolver, 'resolve'>,
  ): void {
    if (!index.artifacts.length) return;
    const uris = [INDEX_URI, ...index.artifacts.flatMap((entry) => [entry.manifestUri, entry.contentUri])];
    const filePaths = uris.map((uri) => resolver.resolve(sessionId, uri).absolutePath);
    this.snapshots.set(sessionId, {
      index,
      verified,
      identities: new Map(filePaths.map((filePath) => [filePath, pathIdentity(filePath)])),
    });
  }

  /**
   * A reader that takes a graph record body from the check that verified `index`, when that index is this session's
   * snapshot and the entry's hash matches; anything else reads the file through `base`. Each caller gets its own copy.
   */
  reader(
    sessionId: string,
    index: InvestigationIndexDocument | undefined,
    base: InvestigationMutationReader,
  ): InvestigationMutationReader {
    const snapshot = this.snapshots.get(sessionId);
    const known = (entry: InvestigationIndexEntry): InvestigationRecord | null => {
      const item = snapshot && snapshot.index === index ? snapshot.verified.get(entry.artifactId) : undefined;
      return item?.record && hashesEqual(item.entry.contentHash, entry.contentHash)
        ? structuredClone(item.record)
        : null;
    };
    return {
      ...base,
      readRecordBody: (entry) => known(entry) ?? base.readRecordBody(entry),
      readRecordBodyOf: <Type extends InvestigationRecordType>(entry: InvestigationIndexEntry, recordType: Type) => {
        // The check parsed the body with the schema of the entry's own record type.
        const record =
          entry.recordType === recordType ? (known(entry) as InvestigationRecordByType[Type] | null) : null;
        return record ?? base.readRecordBodyOf(entry, recordType);
      },
    };
  }

  /** The verified index when none of its files changed since it was checked; otherwise null. */
  reuse(sessionId: string): InvestigationIndexDocument | null {
    const snapshot = this.snapshots.get(sessionId);
    if (!snapshot) return null;
    for (const [filePath, identity] of snapshot.identities) {
      if (pathIdentity(filePath) !== identity) {
        this.snapshots.delete(sessionId);
        return null;
      }
    }
    return snapshot.index;
  }

  forget(sessionId: string): void {
    this.snapshots.delete(sessionId);
  }
}
