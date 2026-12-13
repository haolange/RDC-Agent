import { SessionArtifactError } from './sessionArtifactContract';
import { sessionArtifactResolver } from './SessionArtifactResolver';
import type { SessionArtifactResolver } from './SessionArtifactResolver';
interface Grant {
  ownerSessionId: string;
  refs: Map<string, string>;
  outputs: Set<string>;
  reads: Map<string, string>;
  /** Investigation kinds the child may write into the owner's investigation; never wider than its parent's. */
  writeKinds: ReadonlySet<string>;
}
const grants = new Map<string, Grant>();
/** What a delegated child does with a record it may not replace. */
export const FOREIGN_RECORD_ADVICE =
  "A record you did not write stays its writer's: give your record a new id and cite the original in sourceRefs, or return the revision in your result for the delegating Agent to write.";
/**
 * Freeze explicit read references before child prepareTurn. Never infer ownership from a session-id suffix.
 * `inheritedOutputs` are records an earlier execution of the same Task wrote: the child may revise them as its own,
 * within what the parent itself holds.
 */
export function grantDelegatedArtifactAccess(
  childSessionId: string,
  parentSessionId: string,
  refs: readonly string[],
  writeKinds: readonly string[],
  resolver: Pick<SessionArtifactResolver, 'read'> = sessionArtifactResolver,
  inheritedOutputs: readonly string[] = [],
): () => void {
  if (!childSessionId || !parentSessionId || childSessionId === parentSessionId || grants.has(childSessionId))
    throw new SessionArtifactError('ARTIFACT_SESSION_DENIED', 'invalid child artifact grant');
  const parent = grants.get(parentSessionId);
  const ownerSessionId = parent?.ownerSessionId ?? parentSessionId;
  const allowed = new Map<string, string>();
  for (const uri of refs) {
    if (parent && !parent.refs.has(uri))
      throw new SessionArtifactError('ARTIFACT_SESSION_DENIED', 'nested delegation exceeds granted refs');
    const artifact = resolver.read(ownerSessionId, uri, { limit: 1, expectedHash: parent?.refs.get(uri) });
    allowed.set(uri, artifact.hash);
  }
  const kinds = new Set(parent ? writeKinds.filter((kind) => parent.writeKinds.has(kind)) : writeKinds);
  const outputs = new Set<string>();
  for (const uri of inheritedOutputs) {
    if (parent && !parent.refs.has(uri)) continue;
    allowed.set(
      uri,
      allowed.get(uri) ?? parent?.refs.get(uri) ?? resolver.read(ownerSessionId, uri, { limit: 1 }).hash,
    );
    outputs.add(uri);
  }
  const grant: Grant = { ownerSessionId, refs: allowed, outputs, reads: new Map(), writeKinds: kinds };
  grants.set(childSessionId, grant);
  return () => {
    if (grants.get(childSessionId) !== grant) return;
    // Only main-registered child outputs propagate to its immediate parent. Returned text cannot grant access.
    if (parent && grants.get(parentSessionId) === parent) {
      for (const uri of grant.outputs) parent.refs.set(uri, grant.refs.get(uri)!);
    }
    grants.delete(childSessionId);
  };
}
/** The outputs a child has written so far: its records, tool outputs and receipts, by URI. */
export function delegatedOutputs(sessionId: string): string[] {
  return [...(grants.get(sessionId)?.outputs ?? [])];
}
/** The outputs the child wrote under a URI prefix, with their hashes. */
export function delegatedOutputRefs(sessionId: string, uriPrefix: string): Array<{ uri: string; hash: string }> {
  const grant = grants.get(sessionId);
  return [...(grant?.outputs ?? [])]
    .filter((uri) => uri.startsWith(uriPrefix))
    .map((uri) => ({ uri, hash: grant!.refs.get(uri)! }));
}
export function delegatedArtifactOwner(sessionId: string | null | undefined): string | null {
  return sessionId ? (grants.get(sessionId)?.ownerSessionId ?? null) : null;
}
export function delegatedArtifactReferences(sessionId: string): Array<{ uri: string; hash: string }> | null {
  const grant = grants.get(sessionId);
  return grant ? [...grant.refs].map(([uri, hash]) => ({ uri, hash })) : null;
}
/** Only successful content reads count. Listing, granting and writing an artifact do not read its evidence. */
export function recordDelegatedContentRead(sessionId: string, uri: string, hash: string): void {
  const grant = grants.get(sessionId);
  if (grant && !grant.outputs.has(uri)) grant.reads.set(uri, hash);
}

export function delegatedContentReads(sessionId: string): Array<{ uri: string; hash: string }> {
  return Array.from(grants.get(sessionId)?.reads ?? [], ([uri, hash]) => ({ uri, hash }));
}
export function resolveDelegatedArtifactRead(
  sessionId: string,
  uri: string,
  expectedHash?: string,
): { sessionId: string; expectedHash?: string } {
  const grant = grants.get(sessionId);
  if (!grant) return { sessionId, expectedHash };
  const hash = grant.refs.get(uri);
  if (!hash)
    throw new SessionArtifactError(
      'ARTIFACT_SESSION_DENIED',
      'artifact is not in the frozen delegation grant. investigation_list shows the records this delegation granted; name anything else you need in your result for the delegating Agent.',
    );
  if (expectedHash && expectedHash.replace(/^sha256:/, '') !== hash.replace(/^sha256:/, '')) {
    throw new SessionArtifactError(
      'ARTIFACT_HASH_MISMATCH',
      `expected hash does not match the frozen delegation grant, which pins sha256 ${hash.replace(/^sha256:/, '')}; omit expectedHash to read the granted version.`,
    );
  }
  return { sessionId: grant.ownerSessionId, expectedHash: hash };
}
/** New child outputs are already durable in the owning session before granting readback. */
export function grantDelegatedOutput(sessionId: string, uri: string, hash: string): void {
  const grant = grants.get(sessionId);
  grant?.refs.set(uri, hash);
  grant?.outputs.add(uri);
}

export function assertDelegatedArtifactWrite(sessionId: string, uri: string): void {
  if (!mayWriteDelegatedArtifact(sessionId, uri)) throw delegatedWriteDenied();
}

/** Whether a child may replace this artifact: only what it wrote, or inherited from an earlier run of its Task. */
export function mayWriteDelegatedArtifact(sessionId: string, uri: string): boolean {
  const grant = grants.get(sessionId);
  return !grant || grant.outputs.has(uri);
}

export function delegatedWriteDenied(): SessionArtifactError {
  return new SessionArtifactError(
    'ARTIFACT_SESSION_DENIED',
    `read grant does not authorize replacing a parent artifact. ${FOREIGN_RECORD_ADVICE}`,
  );
}

/** A delegated child records only the kinds its profile declares; an undeclared kind would re-rate the parent's case. */
export function assertDelegatedRecordKind(sessionId: string, kind: string): void {
  const grant = grants.get(sessionId);
  if (grant && !grant.writeKinds.has(kind))
    throw new SessionArtifactError(
      'ARTIFACT_SESSION_DENIED',
      `delegated profile may not write investigation kind "${kind}"`,
    );
}
