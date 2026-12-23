import { readPathIdentity } from '../runtime/fileIdentityMemo';
import { SessionArtifactError } from '../sessions/artifacts/sessionArtifactContract';
import { INDEX_URI } from './investigationRecordKeys';
import { InvestigationIndexDocumentSchema } from './investigationRecordSchemas';
import type { SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';

/** One file of the store as last read, or why it could not be. */
type StoredFile = { text: string; hash: string } | { error: unknown };

/** The text of a session's index, manifests and record bodies at one moment. */
export class InvestigationFiles {
  constructor(private readonly byUri: ReadonlyMap<string, StoredFile>) {}

  read(uri: string): { text: string; hash: string } {
    const file = this.byUri.get(uri);
    if (!file) throw new SessionArtifactError('ARTIFACT_NOT_FOUND', uri);
    if ('error' in file) throw file.error;
    return file;
  }
}

/** Files read at once; enough to overlap the disk's latency, few enough to leave the thread pool to others. */
const READS_AT_ONCE = 16;

export async function eachAtOnce<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = items.values();
  await Promise.all(
    Array.from({ length: Math.min(READS_AT_ONCE, items.length) }, async () => {
      for (const item of queue) await work(item);
    }),
  );
}

/** The manifest and body files an index lists; an index that does not parse lists none, and its reader reports why. */
function indexedFileUris(indexText: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(indexText);
  } catch {
    return [];
  }
  const index = InvestigationIndexDocumentSchema.safeParse(value);
  return index.success
    ? [...new Set(index.data.artifacts.flatMap((entry) => [entry.manifestUri, entry.contentUri]))]
    : [];
}

interface KnownFile {
  absolutePath: string;
  identity: string;
  file: StoredFile;
}

/**
 * Reads whole stores off the event loop. A file is read again only when its identity changed since the last read, and a
 * store with no changed file comes back as the very same `InvestigationFiles`.
 */
export class InvestigationFileReader {
  private readonly sessions = new Map<string, { known: Map<string, KnownFile>; files: InvestigationFiles }>();

  constructor(private readonly resolver: Pick<SessionArtifactResolver, 'load'>) {}

  async load(sessionId: string): Promise<InvestigationFiles> {
    const previous = this.sessions.get(sessionId);
    const known = new Map<string, KnownFile>();
    const byUri = new Map<string, StoredFile>();
    const readAgain: string[] = [];
    const read = async (uri: string): Promise<void> => {
      const last = previous?.known.get(uri);
      if (last && (await readPathIdentity(last.absolutePath)) === last.identity) {
        known.set(uri, last);
        byUri.set(uri, last.file);
        return;
      }
      readAgain.push(uri);
      try {
        const { absolutePath, identity, bytes, hash } = await this.resolver.load(sessionId, uri);
        const file = { text: bytes.toString('utf8').replace(/\r\n/g, '\n'), hash };
        known.set(uri, { absolutePath, identity, file });
        byUri.set(uri, file);
      } catch (error) {
        byUri.set(uri, { error });
      }
    };
    await read(INDEX_URI);
    const index = byUri.get(INDEX_URI);
    await eachAtOnce(index && 'text' in index ? indexedFileUris(index.text) : [], read);
    if (previous && !readAgain.length && known.size === previous.known.size) return previous.files;
    const files = new InvestigationFiles(byUri);
    this.sessions.set(sessionId, { known, files });
    return files;
  }
}
