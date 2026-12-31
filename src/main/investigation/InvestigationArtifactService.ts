import { GpuExecutionReceipts } from '../gpu-tool/GpuExecutionReceipts';
import { sessionArtifactResolver, type SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';
import { InvestigationError, isInvestigationStoreDegraded, toInvestigationError } from './investigationErrors';
import { InvestigationFileReader, InvestigationFiles } from './investigationFiles';
import { INDEX_URI } from './investigationRecordKeys';
import { InvestigationRecordChecks } from './investigationRecordChecks';
import { InvestigationSnapshot, type InvestigationSnapshotHost } from './InvestigationSnapshot';
import {
  commitInvestigationTxn,
  recoverInvestigationTxn,
  withInvestigationTxnLock,
  type InvestigationTxnIo,
  type InvestigationTxnMutation,
} from './investigationTxn';
import { planInvestigationWrite } from './investigationWritePlan';
import type {
  InvestigationArtifactServiceDeps,
  InvestigationWriteInput,
  InvestigationWriteResult,
} from './investigationArtifactWrite';

export type { InvestigationIndexDocument, InvestigationIndexEntry } from './investigationRecordKeys';
export type {
  InvestigationArtifactServiceDeps,
  InvestigationReadResult,
  InvestigationWriteInput,
  InvestigationWriteResult,
} from './investigationArtifactWrite';

/** A store that still asks for repairs after this many commits is read as it is; its queries report what fails. */
const MAX_REPAIR_COMMITS = 8;

/**
 * The investigation records of every session. A reader opens one snapshot and asks it any number of questions; a writer
 * prepares its input on the snapshot taken under the lock, so nothing changes between what it read and what it commits.
 * Files are read off the event loop. A commit writes synchronously, because each step of the transaction must be on
 * disk before the next.
 */
export class InvestigationArtifactService {
  private readonly host: InvestigationSnapshotHost;
  private readonly files: InvestigationFileReader;
  private readonly now: () => Date;
  private readonly onPersistBoundary?: InvestigationArtifactServiceDeps['onPersistBoundary'];
  private readonly lockMaxAttempts?: number;
  private readonly snapshots = new Map<string, InvestigationSnapshot>();
  /** The last task each session's store was given; one starts only when the one before it has ended. */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(deps: InvestigationArtifactServiceDeps = {}) {
    const resolver: SessionArtifactResolver = deps.resolver ?? sessionArtifactResolver;
    this.host = {
      resolver,
      receiptStore: deps.receiptStore ?? new GpuExecutionReceipts(resolver),
      recordChecks: new InvestigationRecordChecks(resolver),
    };
    this.files = new InvestigationFileReader(resolver);
    this.now = deps.now ?? (() => new Date());
    this.onPersistBoundary = deps.onPersistBoundary;
    this.lockMaxAttempts = deps.lockMaxAttempts;
  }

  /** The session's records as they stand now, recovered and repaired. */
  async snapshot(sessionId: string | null | undefined): Promise<InvestigationSnapshot> {
    assertSession(sessionId);
    return this.exclusive(sessionId, async () => {
      try {
        return await this.open(sessionId);
      } catch (error) {
        // A store whose transaction cannot be recovered still opens, for the display that shows it as degraded.
        if (!isInvestigationStoreDegraded(error)) throw error;
        return new InvestigationSnapshot(
          sessionId,
          new InvestigationFiles(new Map([[INDEX_URI, { error }]])),
          this.host,
        );
      }
    });
  }

  /** Writes the record `prepare` makes of the current store. What `prepare` read cannot change before the commit. */
  async writeRecord(
    sessionId: string | null | undefined,
    prepare: (snapshot: InvestigationSnapshot) => InvestigationWriteInput,
  ): Promise<InvestigationWriteResult> {
    assertSession(sessionId);
    return this.exclusive(sessionId, async () => {
      const snapshot = await this.open(sessionId);
      const { mutations, result } = planInvestigationWrite(snapshot, this.host, prepare(snapshot), this.now());
      this.commit(sessionId, mutations);
      return result;
    });
  }

  private async open(sessionId: string): Promise<InvestigationSnapshot> {
    recoverInvestigationTxn(sessionId, this.txnIo());
    for (let commits = 0; ; commits += 1) {
      const files = await this.files.load(sessionId);
      let snapshot = this.snapshots.get(sessionId);
      if (snapshot?.files !== files) snapshot = new InvestigationSnapshot(sessionId, files, this.host);
      // What a record cites is judged once per snapshot, so a cited file that changed needs a new one.
      if (await snapshot.warm()) snapshot = new InvestigationSnapshot(sessionId, files, this.host);
      const repairs = commits < MAX_REPAIR_COMMITS ? snapshot.repairs() : [];
      if (!repairs.length) {
        this.snapshots.set(sessionId, snapshot);
        return snapshot;
      }
      this.commit(sessionId, repairs);
    }
  }

  private commit(sessionId: string, mutations: InvestigationTxnMutation[]): void {
    try {
      commitInvestigationTxn(sessionId, mutations, this.txnIo(), { onPersistBoundary: this.onPersistBoundary });
    } catch (error) {
      throw error instanceof InvestigationError ? error : toInvestigationError(error);
    }
  }

  private txnIo(): InvestigationTxnIo {
    const { resolver } = this.host;
    return {
      resolve: (id, uri) => resolver.resolve(id, uri),
      write: (id, uri, text) => resolver.write(id, uri, text, { mimeType: 'application/json' }),
    };
  }

  /** One task at a time per session: first within this process, then against others through the store's lock file. */
  private exclusive<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const locked = async () => {
      const { sessionPath } = this.host.resolver.resolve(sessionId, INDEX_URI);
      return withInvestigationTxnLock(sessionPath, task, { maxAttempts: this.lockMaxAttempts });
    };
    const run = (this.queues.get(sessionId) ?? Promise.resolve()).then(locked);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(sessionId, settled);
    void settled.then(() => {
      if (this.queues.get(sessionId) === settled) this.queues.delete(sessionId);
    });
    return run;
  }
}

function assertSession(sessionId: string | null | undefined): asserts sessionId is string {
  if (!sessionId?.trim())
    throw new InvestigationError('INVESTIGATION_SESSION_DENIED', 'an owning session is required.');
}

export const investigationArtifactService = new InvestigationArtifactService();
