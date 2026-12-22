import fs from 'node:fs';
import path from 'node:path';
import { childScopePrefix } from '@shared/utils/executionScope';
import { AppError } from '@shared/errors/appError';
import { BLOBS_DIRECTORY } from './requestSnapshotBlobs';

export interface RequestUsageSnapshot {
  observedAt: number;
  isReservation: false;
  source: 'committed-request-snapshots';
  scopeId: string;
  committedRequests: { own: number; descendants: number; total: number };
}

/** Count the existing request commits, including failures and auxiliary turns.
 * Never parse or retain request messages, credentials, or provider reasoning.
 * This is local attempt accounting, not provider billing or remaining quota.
 * The result stays the same size however long the session runs: the model carries every answer in its history.
 */
export function readRequestUsage(rootPath: string, scopeId: string): RequestUsageSnapshot {
  const scopeKey = scopeId.replace(/[^a-zA-Z0-9._-]/g, '-');
  const childPrefix = childScopePrefix(scopeId).replace(/[^a-zA-Z0-9._-]/g, '-');
  let own = 0;
  let descendants = 0;
  const entries = fs.existsSync(rootPath) ? fs.readdirSync(rootPath, { withFileTypes: true }) : [];
  for (const scope of entries) {
    if (scope.name !== scopeKey && !scope.name.startsWith(childPrefix)) continue;
    if (!scope.isDirectory()) throw new AppError('REQUEST_USAGE_SCOPE_NOT_DIRECTORY');
    const committed = countScopeRequests(path.join(rootPath, scope.name));
    if (scope.name === scopeKey) own = committed;
    else descendants += committed;
  }
  return {
    observedAt: Date.now(),
    isReservation: false,
    source: 'committed-request-snapshots',
    scopeId,
    committedRequests: { own, descendants, total: own + descendants },
  };
}

function countScopeRequests(scopePath: string): number {
  let committed = 0;
  for (const turn of fs.readdirSync(scopePath, { withFileTypes: true })) {
    if (turn.name === BLOBS_DIRECTORY) continue;
    if (!turn.isDirectory()) {
      if (turn.isSymbolicLink()) throw new AppError('REQUEST_USAGE_TURN_LINK_DENIED');
      continue;
    }
    const requests = fs
      .readdirSync(path.join(scopePath, turn.name), { withFileTypes: true })
      .filter((entry) => /^\d+-.+\.json$/.test(entry.name));
    if (requests.some((entry) => !entry.isFile())) throw new AppError('REQUEST_USAGE_COMMIT_NOT_FILE');
    committed += requests.length;
  }
  return committed;
}
