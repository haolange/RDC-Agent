import * as crypto from 'crypto';
import * as fs from 'fs';
import { SessionArtifactError } from '../../sessions/artifacts/sessionArtifactContract';
import { formatSessionArtifactUri } from '../../sessions/artifacts/sessionArtifactContract';
import { delegatedArtifactOwner } from '../../sessions/artifacts/DelegatedArtifactAccess';
import { sha256Hex } from '../../runtime/contentHash';
import type { SessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';

/**
 * Where an execution's tool outputs live: a delegated child writes into its root owner's store under a prefix derived
 * from its own scope, so two executions never share a call's provenance.
 */
export function toolArtifactNamespace(sessionId: string): { owner: string; prefix: string } {
  const owner = delegatedArtifactOwner(sessionId) ?? sessionId;
  return { owner, prefix: owner === sessionId ? '' : `${sha256Hex(Buffer.from(sessionId)).slice(0, 24)}-` };
}

/** The raster types the artifact store keeps, by the extension their content-addressed file carries. */
export const STORABLE_IMAGE_EXTENSION: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/**
 * `image` files are the pixels a tool result returned, each listed by the receipt that produced it. `media` files
 * are pixels kept by conversation context outside any tool receipt, such as a user attachment of an ended turn.
 */
export type StoredImageKind = 'image' | 'media';

/** Reuse verified pixels, never a call's provenance or an artifact from another execution namespace. */
export function storeToolImage(
  resolver: SessionArtifactResolver,
  target: { owner: string; namespace: string; kind: StoredImageKind },
  image: { extension: string; mimeType: string; bytes: Buffer },
): { uri: string; hash: string; created: boolean } {
  const hash = crypto.createHash('sha256').update(image.bytes).digest('hex');
  const uri = formatSessionArtifactUri('tool-outputs', `${target.namespace}${target.kind}-${hash}.${image.extension}`);
  if (fs.existsSync(resolver.resolve(target.owner, uri).absolutePath)) {
    // A conflicting content-addressed file is corruption, not permission to overwrite it.
    const existing = resolver.loadSync(target.owner, uri, { expectedHash: hash });
    if (existing.size !== image.bytes.length || existing.mimeType !== image.mimeType) {
      throw new SessionArtifactError('ARTIFACT_HASH_MISMATCH', 'stored image metadata does not match its pixels.');
    }
    return { uri, hash, created: false };
  }
  const written = resolver.write(target.owner, uri, image.bytes, { mimeType: image.mimeType });
  return { uri: written.uri, hash: written.hash, created: true };
}
