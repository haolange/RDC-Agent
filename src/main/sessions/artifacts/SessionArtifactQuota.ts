/**
 * Session-level artifact quota ledger: in-memory reservations over the bytes on disk. Nothing of it is persisted:
 * after a restart the disk walk is the whole truth, so a reservation a crash interrupted cannot leak.
 */

import * as path from 'path';
import { generateShortId } from '@shared/utils/id';
import { SessionArtifactError } from './sessionArtifactContract';

export interface SessionArtifactQuotaSnapshot {
  diskBytes: number;
  reservedBytes: number;
  liveBytes: number;
  diskToolOutputFiles: number;
  reservedToolOutputFiles: number;
  liveToolOutputFiles: number;
}

export interface SessionArtifactReservation {
  id: string;
  artifactsRoot: string;
  incomingBytes: number;
  existingBytes: number;
  deltaBytes: number;
  extraFiles: number;
}

interface LedgerState {
  reservedBytes: number;
  reservedToolOutputFiles: number;
  reservations: Map<string, SessionArtifactReservation>;
}

const ledgers = new Map<string, LedgerState>();

function ledgerKey(artifactsRoot: string): string {
  return path.resolve(artifactsRoot);
}

function getState(artifactsRoot: string): LedgerState {
  const key = ledgerKey(artifactsRoot);
  let state = ledgers.get(key);
  if (!state) {
    state = { reservedBytes: 0, reservedToolOutputFiles: 0, reservations: new Map() };
    ledgers.set(key, state);
  }
  return state;
}

/** A write's temp sibling: never an artifact, never counted, swept on the first touch after a restart. */
export function isSessionArtifactTempFile(filePath: string): boolean {
  return filePath.toLowerCase().endsWith('.tmp');
}

export function resetSessionArtifactQuotaLedger(): void {
  ledgers.clear();
}

export function getSessionArtifactQuotaSnapshot(
  artifactsRoot: string,
  disk: { bytes: number; toolOutputFiles: number },
): SessionArtifactQuotaSnapshot {
  const state = getState(artifactsRoot);
  return {
    diskBytes: disk.bytes,
    reservedBytes: state.reservedBytes,
    liveBytes: disk.bytes + state.reservedBytes,
    diskToolOutputFiles: disk.toolOutputFiles,
    reservedToolOutputFiles: state.reservedToolOutputFiles,
    liveToolOutputFiles: disk.toolOutputFiles + state.reservedToolOutputFiles,
  };
}

export function replaceSessionArtifactQuotaFromDisk(
  artifactsRoot: string,
  disk: { bytes: number; toolOutputFiles: number },
): SessionArtifactQuotaSnapshot {
  const key = ledgerKey(artifactsRoot);
  ledgers.set(key, { reservedBytes: 0, reservedToolOutputFiles: 0, reservations: new Map() });
  return getSessionArtifactQuotaSnapshot(artifactsRoot, disk);
}

export function reserveSessionArtifactQuota(input: {
  artifactsRoot: string;
  diskBytes: number;
  diskToolOutputFiles: number;
  incomingBytes: number;
  existingBytes: number;
  extraFiles: number;
  maxSessionBytes: number;
  maxToolOutputFiles: number;
}): SessionArtifactReservation {
  const state = getState(input.artifactsRoot);
  const deltaBytes = Math.max(0, input.incomingBytes - input.existingBytes);
  const extraFiles = Math.max(0, input.extraFiles);
  const nextBytes = input.diskBytes + state.reservedBytes + deltaBytes;
  if (nextBytes > input.maxSessionBytes) {
    throw new SessionArtifactError(
      'ARTIFACT_QUOTA_EXCEEDED',
      `session artifacts would be ${nextBytes} bytes (cap ${input.maxSessionBytes}).`,
    );
  }
  const nextFiles = input.diskToolOutputFiles + state.reservedToolOutputFiles + extraFiles;
  if (extraFiles > 0 && nextFiles > input.maxToolOutputFiles) {
    throw new SessionArtifactError(
      'ARTIFACT_QUOTA_EXCEEDED',
      `tool-outputs would have ${nextFiles} files (cap ${input.maxToolOutputFiles}).`,
    );
  }
  const reservation: SessionArtifactReservation = {
    id: `res-${process.pid}-${generateShortId()}`,
    artifactsRoot: ledgerKey(input.artifactsRoot),
    incomingBytes: input.incomingBytes,
    existingBytes: input.existingBytes,
    deltaBytes,
    extraFiles,
  };
  state.reservations.set(reservation.id, reservation);
  state.reservedBytes += deltaBytes;
  state.reservedToolOutputFiles += extraFiles;
  return reservation;
}

/** The write landed (its bytes are now on disk) or failed: either way the reservation no longer counts. */
export function releaseSessionArtifactReservation(reservation: SessionArtifactReservation): void {
  const state = getState(reservation.artifactsRoot);
  if (!state.reservations.delete(reservation.id)) return;
  state.reservedBytes = Math.max(0, state.reservedBytes - reservation.deltaBytes);
  state.reservedToolOutputFiles = Math.max(0, state.reservedToolOutputFiles - reservation.extraFiles);
}
