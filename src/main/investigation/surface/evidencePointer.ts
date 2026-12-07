import { createHash } from 'node:crypto';
import * as fs from 'fs';
import { bareInvestigationHash, type InvestigationContentRef } from '@shared/types/renderdocInvestigation';
import { decodeArtifactJson } from '../../sessions/artifacts/SessionArtifactJsonInspection';
import { isSessionArtifactizedEnvelope } from '../../sessions/artifacts/sessionArtifactContract';
import type { SessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';

/** A binding that does not resolve; the caller names the block it belongs to. */
export class BindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BindingError';
  }
}

const DOCUMENT_LIMIT = 16;
/** Decoded tool results by owner, URI and hash: the bytes behind a hash never change, so neither does the document. */
const documents = new Map<string, unknown>();

const textBlockIndex = (content: unknown): number => {
  const blocks = Array.isArray(content) ? content : [];
  const indexes = blocks.flatMap((block, index) =>
    block && typeof block === 'object' && (block as Record<string, unknown>).type === 'text' ? [index] : [],
  );
  if (indexes.length !== 1) throw new BindingError('the tool result has no single text block to point into');
  return indexes[0]!;
};

function decodeToolResult(bytes: Buffer, uri: string): unknown {
  try {
    const { value: envelope } = decodeArtifactJson(bytes, []);
    if (!isSessionArtifactizedEnvelope(envelope)) throw new BindingError(`${uri} is not a tool result`);
    const { value, sourceResultTruncated } = decodeArtifactJson(bytes, [
      `/content/${textBlockIndex(envelope.content)}/text`,
    ]);
    if (sourceResultTruncated)
      throw new BindingError(`${uri} was truncated when it was recorded; read the data again so it fits`);
    return value;
  } catch (error) {
    if (error instanceof BindingError) throw error;
    throw new BindingError(`${uri} does not decode as a tool result: ${(error as Error).message}`);
  }
}

/**
 * The JSON text of a tool result an Evidence record cites, verified against the hash the record cites: bytes that
 * changed or went missing since then never stand in for the original.
 */
export function toolResultDocument(
  resolver: SessionArtifactResolver,
  owner: string,
  ref: InvestigationContentRef,
): unknown {
  const expected = bareInvestigationHash(ref.expectedHash);
  const key = `${owner}|${ref.uri}|${expected}`;
  if (documents.has(key)) return documents.get(key);
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(resolver.resolve(owner, ref.uri).absolutePath);
  } catch (error) {
    throw new BindingError(`${ref.uri} cannot be read: ${(error as Error).message}`);
  }
  if (createHash('sha256').update(bytes).digest('hex') !== expected)
    throw new BindingError(`${ref.uri} no longer has the bytes the evidence cites`);
  const document = decodeToolResult(bytes, ref.uri);
  documents.set(key, document);
  if (documents.size > DOCUMENT_LIMIT) documents.delete(documents.keys().next().value!);
  return document;
}

/** The value an RFC 6901 pointer selects, through own properties and array indexes only. */
export function selectPointer(document: unknown, pointer: string): unknown {
  let current = document;
  for (const segment of pointer === '' ? [] : pointer.slice(1).split('/')) {
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(current) ? !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= current.length : true) {
      if (!current || typeof current !== 'object' || Array.isArray(current) || !Object.hasOwn(current, key))
        throw new BindingError(`${pointer} does not exist in the tool result (no "${key}")`);
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}
