import * as fs from 'fs';
import * as path from 'path';
import { isSubagentScopeId } from '@shared/utils/executionScope';
import { writeFileAtomicLatest } from '../../runtime/atomicFile';
import { appendJsonl, assertNoJsonlDiagnostics, readJsonl } from '../../runtime/jsonl';
import {
  SessionContextTurnEntrySchema,
  SessionShellStateSchema,
  toSessionShellStateManifest,
  UsageLedgerLineSchema,
} from './storageSchema';
import type { UsageLedgerLine } from '@shared/types/usageReport';
import type { SessionContextTurnEntry } from '../../agent-runtime/context/SessionContextJournal';
import type { StorageIo } from '../../runtime/StorageIo';

/** What the per-session context files need: file I/O and where each session lives. */
export interface SessionContextHost {
  io: StorageIo;
  sessions: { findSessionLocation(sessionId: string): { sessionPath: string } | null };
}

export class SessionContextStore {
  constructor(private readonly host: SessionContextHost) {}

  getUsageLedgerPath(sessionId: string): string {
    const location = this.host.sessions.findSessionLocation(sessionId);
    if (!location) throw new Error(`Session not found for usage ledger: ${sessionId}`);
    return path.join(location.sessionPath, 'usage-ledger.jsonl');
  }

  /** The session's usage ledger, oldest call first; a line that does not parse fails the read and names the file. */
  readUsageLedger(sessionId: string): UsageLedgerLine[] {
    const ledgerPath = this.getUsageLedgerPath(sessionId);
    const result = readJsonl(ledgerPath, UsageLedgerLineSchema.parse);
    assertNoJsonlDiagnostics(ledgerPath, result.diagnostics);
    return result.records;
  }

  appendUsageLedger(sessionId: string, line: UsageLedgerLine): void {
    appendJsonl(this.getUsageLedgerPath(sessionId), line);
  }

  getSessionShellStatePath(sessionId: string): string | null {
    const location = this.host.sessions.findSessionLocation(sessionId);
    if (!location) return null;
    return path.join(location.sessionPath, 'shell-state.json');
  }

  readSessionShellCwd(sessionId: string): string | null {
    if (isSubagentScopeId(sessionId)) {
      return null;
    }
    const statePath = this.getSessionShellStatePath(sessionId);
    if (!statePath) return null;
    return this.host.io.readJson(statePath, SessionShellStateSchema)?.state.cwd ?? null;
  }

  writeSessionShellCwd(sessionId: string, cwd: string): void {
    if (isSubagentScopeId(sessionId)) {
      return;
    }
    const statePath = this.getSessionShellStatePath(sessionId);
    if (!statePath) {
      throw new Error(`Session not found for shell state: ${sessionId}`);
    }
    // Every shell call records its working directory: a crash loses at most the last one, and the next call starts
    // from the project root or the directory recorded before it.
    writeFileAtomicLatest(statePath, JSON.stringify(toSessionShellStateManifest({ cwd }), null, 2));
  }

  writeSessionContextJournal(sessionId: string, entries: SessionContextTurnEntry[]): void {
    this.host.io.writeJsonlAtomic(this.getSessionContextJournalPath(sessionId), entries);
  }

  clearSessionContextState(sessionId: string): void {
    this.writeSessionContextJournal(sessionId, []);
  }

  getSessionContextJournalPath(sessionId: string): string {
    const location = this.host.sessions.findSessionLocation(sessionId);
    if (!location) throw new Error(`Session not found for context journal: ${sessionId}`);
    return path.join(location.sessionPath, 'session-context.jsonl');
  }

  readSessionContextJournal(
    sessionId: string,
    select?: (entry: SessionContextTurnEntry) => boolean,
  ): SessionContextTurnEntry[] {
    const journalPath = this.getSessionContextJournalPath(sessionId);
    if (!fs.existsSync(journalPath)) return [];
    const result = readJsonl(journalPath, SessionContextTurnEntrySchema.parse, select);
    assertNoJsonlDiagnostics(journalPath, result.diagnostics);
    return result.records;
  }

  appendSessionContextTurn(sessionId: string, entry: SessionContextTurnEntry): void {
    appendJsonl(this.getSessionContextJournalPath(sessionId), entry);
  }
}
