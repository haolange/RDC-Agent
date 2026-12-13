import * as fs from 'fs';
import { INDEX_URI, type InvestigationIndexDocument } from './investigationRecordKeys';

/** What a file is now. The same inode, size, and modification and change times mean the bytes that were checked. */
function fileIdentity(filePath: string): string {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : 'missing';
}

/**
 * Indexes that passed the full integrity check, kept across calls. One stays valid while the index file and every
 * manifest and body it lists are still the same files. A change made anywhere, this process included, sends the next
 * read back through the full check; the store's own writes also drop the snapshot directly.
 */
export class VerifiedIndexSnapshots {
  private readonly snapshots = new Map<
    string,
    { index: InvestigationIndexDocument; identities: ReadonlyMap<string, string> }
  >();

  /**
   * Record an index that has just passed the check, with the identity of the index file and of each manifest and body
   * the check read. An empty store is cheap to read and is not kept.
   */
  remember(sessionId: string, index: InvestigationIndexDocument, filePathOf: (uri: string) => string): void {
    if (!index.artifacts.length) return;
    const uris = [INDEX_URI, ...index.artifacts.flatMap((entry) => [entry.manifestUri, entry.contentUri])];
    const filePaths = uris.map(filePathOf);
    this.snapshots.set(sessionId, {
      index,
      identities: new Map(filePaths.map((filePath) => [filePath, fileIdentity(filePath)])),
    });
  }

  /** The verified index when none of its files changed since it was checked; otherwise null. */
  reuse(sessionId: string): InvestigationIndexDocument | null {
    const snapshot = this.snapshots.get(sessionId);
    if (!snapshot) return null;
    for (const [filePath, identity] of snapshot.identities) {
      if (fileIdentity(filePath) !== identity) {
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
