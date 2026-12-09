import { createHash } from 'crypto';
import { AppError } from '@shared/errors/appError';
import { rdcDigest } from './RdcOperationCatalog';
/**
 * Per-session RDC context leases. Tools must verify ownership before reading.
 * Parent sessions may grant one scoped, lifecycle-bound delegated lease to a child.
 */

import type { RdcRuntimeContext } from '@shared/types/session';

export const RDC_LEASE_DELEGATE_DENIED = 'RDC_LEASE_DELEGATE_DENIED';
export const RDC_LEASE_DUAL_OWNER = 'RDC_LEASE_DUAL_OWNER';

export interface RdcContextLease {
  contextId: string;
  version: number;
  ownerSessionId: string;
  ownerProjectId: string | null;
  captureHash: string | null;
  runtimeContext: RdcRuntimeContext;
  updatedAt: number;
  /** Parent session id when this lease is a delegated copy. Independent leases omit it. */
  delegatedFrom?: string;
  /** Parent turn that owns the delegated grant. */
  ownerTurnId?: string;
  parentVersion?: number;
  quarantineReason?: string;
  /** Main-observed failure used to bound one same-condition recovery attempt; present whenever a reason is. */
  quarantineCause?: RdcQuarantineCause;
}

export interface RdcQuarantineCause {
  operation: string;
  /** `rdcDigest` of the native arguments the failing call sent. */
  argsFingerprint: string;
  /** The observed failure: RDC-Tool's error code or the Agent code that stopped the call. */
  code: string;
}

/** One failure that leaves the owning replay uncertain: everything a quarantine must record. */
export interface RdcFault {
  sessionId: string;
  /** The lease version the failing call ran under; a newer binding is left alone. */
  expectedVersion: number;
  operation: string;
  nativeArgs: unknown;
  cause: string;
  reason: string;
}

export interface GrantDelegatedLeaseInput {
  parentSessionId: string;
  childSessionId: string;
  projectId?: string | null;
  ownerTurnId: string;
}

const leasesBySession = new Map<string, RdcContextLease>();
/** At most one live delegated child per parent. */
const delegatedChildByParent = new Map<string, string>();
let versionSeq = 0;

function computeCaptureHash(runtimeContext: RdcRuntimeContext): string | null {
  const captureKey = runtimeContext.captureFileId ?? runtimeContext.captureId ?? runtimeContext.replaySessionId ?? null;
  if (!captureKey) return null;
  return createHash('sha256').update(captureKey).digest('hex').slice(0, 16);
}

function cloneRuntimeContext(runtimeContext: RdcRuntimeContext): RdcRuntimeContext {
  return {
    ...runtimeContext,
    raw: runtimeContext.raw ? { ...runtimeContext.raw } : undefined,
  };
}

/**
 * Bind or clear a per-session RDC context lease.
 * Empty sessionId is fail-closed (returns null; does not write any global mirror).
 */
export function setRdcRuntimeContextForSession(
  sessionId: string,
  runtimeContext: RdcRuntimeContext | null,
  options?: { projectId?: string | null },
): RdcContextLease | null {
  const trimmed = sessionId.trim();
  if (!trimmed) {
    return null;
  }
  if (!runtimeContext) {
    const existing = leasesBySession.get(trimmed);
    const delegatedChild = delegatedChildByParent.get(trimmed);
    if (delegatedChild) {
      throw new AppError('RDC_LEASE_DUAL_OWNER', 'join delegated execution before clearing the parent binding.');
    }
    if (existing?.delegatedFrom && delegatedChildByParent.get(existing.delegatedFrom) === trimmed) {
      delegatedChildByParent.delete(existing.delegatedFrom);
    }
    leasesBySession.delete(trimmed);
    return null;
  }
  const existing = leasesBySession.get(trimmed);
  if (delegatedChildByParent.has(trimmed)) {
    throw new AppError('RDC_LEASE_DUAL_OWNER', 'join delegated execution before rebinding.');
  }
  if (existing?.delegatedFrom) {
    return null;
  }
  versionSeq += 1;
  const lease: RdcContextLease = {
    contextId: runtimeContext.contextId,
    version: versionSeq,
    ownerSessionId: trimmed,
    ownerProjectId: options?.projectId ?? null,
    captureHash: computeCaptureHash(runtimeContext),
    runtimeContext: cloneRuntimeContext(runtimeContext),
    updatedAt: Date.now(),
  };
  leasesBySession.set(trimmed, lease);
  return lease;
}

export function getRdcContextLease(sessionId: string | null | undefined): RdcContextLease | null {
  if (!sessionId) return null;
  const lease = leasesBySession.get(sessionId);
  if (!lease) return null;
  return {
    ...lease,
    runtimeContext: cloneRuntimeContext(lease.runtimeContext),
    ...(lease.quarantineCause ? { quarantineCause: { ...lease.quarantineCause } } : {}),
  };
}

/**
 * UI / no-session summary helper: pick the most recently updated lease.
 * Tools must still use assertRdcContextLeaseOwnership with an explicit sessionId.
 */
export function getMostRecentRdcContextLease(): RdcContextLease | null {
  let latest: RdcContextLease | null = null;
  for (const sessionId of listRdcContextLeaseSessionIds()) {
    const lease = getRdcContextLease(sessionId);
    if (!lease) continue;
    if (!latest || lease.updatedAt > latest.updatedAt) {
      latest = lease;
    }
  }
  return latest;
}

/**
 * Verify that the calling session owns the lease for the requested context.
 * Fail-closed: missing session or mismatched ownership returns null.
 * Does not fall back to a parent session.
 */
export function assertRdcContextLeaseOwnership(input: {
  sessionId?: string | null;
  contextId?: string | null;
  projectId?: string | null;
}): RdcContextLease | null {
  const sessionId = input.sessionId?.trim();
  if (!sessionId) return null;
  const lease = leasesBySession.get(sessionId);
  if (!lease) return null;
  if (lease.ownerSessionId !== sessionId || lease.quarantineReason || delegatedChildByParent.has(sessionId))
    return null;
  if (lease.delegatedFrom) {
    const parent = leasesBySession.get(lease.delegatedFrom);
    if (
      !parent ||
      parent.quarantineReason ||
      parent.version !== lease.parentVersion ||
      delegatedChildByParent.get(lease.delegatedFrom) !== sessionId
    )
      return null;
  }
  if (input.contextId && lease.contextId !== input.contextId) return null;
  if (input.projectId !== undefined && lease.ownerProjectId !== input.projectId) {
    return null;
  }
  return getRdcContextLease(sessionId);
}

/** The session's own quarantined lease in the project: only recovery may act on it. */
export function quarantinedRdcContextLease(input: { sessionId: string; projectId: string }): RdcContextLease | null {
  const lease = getRdcContextLease(input.sessionId);
  return lease?.quarantineReason &&
    lease.quarantineCause &&
    !lease.delegatedFrom &&
    lease.ownerSessionId === input.sessionId &&
    lease.ownerProjectId === input.projectId
    ? lease
    : null;
}

function failDelegatedLease(code: string, detail: string): never {
  throw new Error(`${code}: ${detail}`);
}

/**
 * Copy the parent session's RDC context onto the child as a delegated lease.
 * Child leases are not transferable. Only one live delegated child per parent.
 */
export function grantDelegatedLease(input: GrantDelegatedLeaseInput): RdcContextLease {
  const parentSessionId = input.parentSessionId.trim();
  const childSessionId = input.childSessionId.trim();
  const ownerTurnId = input.ownerTurnId.trim();
  if (!parentSessionId) {
    failDelegatedLease(RDC_LEASE_DELEGATE_DENIED, 'parent session id is required.');
  }
  if (!childSessionId) {
    failDelegatedLease(RDC_LEASE_DELEGATE_DENIED, 'child session id is required.');
  }
  if (!ownerTurnId) {
    failDelegatedLease(RDC_LEASE_DELEGATE_DENIED, 'ownerTurnId is required.');
  }
  if (parentSessionId === childSessionId) {
    failDelegatedLease(RDC_LEASE_DELEGATE_DENIED, 'child session must be distinct from parent.');
  }

  const parentLease = leasesBySession.get(parentSessionId);
  if (!parentLease) {
    failDelegatedLease(
      RDC_LEASE_DELEGATE_DENIED,
      'parent session has no RDC runtime context lease: no capture is open in this session; ask the user to open one in the Capture panel, then delegate again.',
    );
  }
  if (parentLease.quarantineReason)
    failDelegatedLease(RDC_LEASE_DELEGATE_DENIED, 'parent binding requires controlled recovery.');
  if (parentLease.delegatedFrom) {
    failDelegatedLease(RDC_LEASE_DELEGATE_DENIED, 'child lease is not independently transferable.');
  }
  if (input.projectId != null && parentLease.ownerProjectId !== input.projectId) {
    failDelegatedLease(RDC_LEASE_DELEGATE_DENIED, 'projectId does not match the parent RDC lease.');
  }

  const existingChild = delegatedChildByParent.get(parentSessionId);
  if (existingChild && existingChild !== childSessionId && leasesBySession.has(existingChild)) {
    failDelegatedLease(RDC_LEASE_DUAL_OWNER, 'parent already has a live delegated RDC lease.');
  }

  const existingLease = leasesBySession.get(childSessionId);
  if (existingLease && !existingLease.delegatedFrom) {
    failDelegatedLease(RDC_LEASE_DELEGATE_DENIED, 'child session already holds an independent RDC lease.');
  }
  if (existingLease?.delegatedFrom && existingLease.delegatedFrom !== parentSessionId) {
    failDelegatedLease(RDC_LEASE_DELEGATE_DENIED, 'child session already holds a delegated RDC lease.');
  }

  versionSeq += 1;
  const lease: RdcContextLease = {
    contextId: parentLease.contextId,
    version: versionSeq,
    ownerSessionId: childSessionId,
    ownerProjectId: parentLease.ownerProjectId,
    captureHash: parentLease.captureHash,
    runtimeContext: cloneRuntimeContext(parentLease.runtimeContext),
    updatedAt: Date.now(),
    delegatedFrom: parentSessionId,
    parentVersion: parentLease.version,
    ownerTurnId,
  };
  leasesBySession.set(childSessionId, lease);
  delegatedChildByParent.set(parentSessionId, childSessionId);
  return getRdcContextLease(childSessionId)!;
}

/** Remove a child's delegated binding. Parent lease is unchanged. */
export function revokeDelegatedLease(childSessionId: string, options?: { operationStopped: boolean }): boolean {
  const trimmed = childSessionId.trim();
  if (!trimmed) return false;
  const lease = leasesBySession.get(trimmed);
  if (lease?.delegatedFrom && (options?.operationStopped !== true || lease.quarantineReason)) {
    // The child's own fault carries over; an unconfirmed exit is a fault of the delegation itself.
    quarantineRdcContext(
      lease.delegatedFrom,
      lease.parentVersion,
      lease.quarantineReason ?? 'Delegated operation exit was not confirmed.',
      lease.quarantineCause ?? {
        operation: 'rdc.delegation',
        argsFingerprint: rdcDigest({ childSessionId: trimmed, ownerTurnId: lease.ownerTurnId ?? null }),
        code: 'RDC_RECOVERY_CHILD_EXIT_UNCONFIRMED',
      },
    );
  }
  for (const [parent, child] of delegatedChildByParent) {
    if (child === trimmed) {
      delegatedChildByParent.delete(parent);
    }
  }
  if (!lease?.delegatedFrom) {
    return false;
  }
  leasesBySession.delete(trimmed);
  return true;
}

export function getDelegatedChildSessionId(parentSessionId: string): string | null {
  const trimmed = parentSessionId.trim();
  if (!trimmed) return null;
  const child = delegatedChildByParent.get(trimmed);
  if (!child || !leasesBySession.has(child)) return null;
  return child;
}

export function clearRdcContextLeases(): void {
  leasesBySession.clear();
  delegatedChildByParent.clear();
  versionSeq = 0;
}

export function listRdcContextLeaseSessionIds(): string[] {
  return Array.from(leasesBySession.keys());
}

/**
 * The one way an uncertain native outcome is recorded: the owning lease is preserved for inspection but refuses
 * further execution or delegation, and its cause (operation, `rdcDigest` of the native arguments, observed code) is
 * what controlled recovery compares against.
 */
export function registerRdcFault(fault: RdcFault): void {
  quarantineRdcContext(fault.sessionId, fault.expectedVersion, fault.reason, {
    operation: fault.operation,
    argsFingerprint: rdcDigest(fault.nativeArgs),
    code: fault.cause,
  });
}

function quarantineRdcContext(
  sessionId: string,
  expectedVersion: number | undefined,
  reason: string,
  cause: RdcQuarantineCause,
): void {
  const lease = leasesBySession.get(sessionId);
  if (!lease || (expectedVersion !== undefined && lease.version !== expectedVersion)) return;
  lease.quarantineReason = reason;
  // A later cleanup error must not replace the first observed native failure.
  lease.quarantineCause ??= { ...cause };
}
