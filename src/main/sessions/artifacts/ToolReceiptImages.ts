import * as fs from 'fs';
import { z } from 'zod';
import { FileIdentityMemo } from '../../runtime/fileIdentityMemo';
import { decodeArtifactJson } from './SessionArtifactJsonInspection';
import { SessionArtifactError, isSessionArtifactizedEnvelope } from './sessionArtifactContract';
import type { StoredToolImageRef } from './sessionArtifactContract';
import type { SessionArtifactResolver } from './SessionArtifactResolver';

/** An image block as a tool-result receipt stores it: the content-addressed file and its pixels' identity. */
export const StoredToolImageRefSchema = z.object({
  type: z.literal('image'),
  ref: z.string(),
  hash: z.string(),
  mimeType: z.string(),
  bytes: z.number(),
}) satisfies z.ZodType<StoredToolImageRef>;

const TOOL_RECEIPT_URI = /^session:\/\/tool-outputs\/[^/]+\.json$/u;
const TOOL_IMAGE_URI = /^session:\/\/tool-outputs\/(?:[a-f0-9]{24}-)?image-([a-f0-9]{64})\.[a-z]+$/u;
const RDC_RECEIPT_URI = /^session:\/\/tool-outputs\/rdc-receipt-/u;

export function isToolImageUri(uri: string): boolean {
  return TOOL_IMAGE_URI.test(uri);
}

/** The SHA-256 a content-addressed tool image's file name carries; null for anything that is not a tool image. */
export function toolImageUriHash(uri: string): string | null {
  return TOOL_IMAGE_URI.exec(uri)?.[1] ?? null;
}

/**
 * The images a tool-result receipt lists: those the model saw and any evidence pixels kept beside them, such as a
 * region read's source. A URI that is not a tool-result receipt lists none.
 */
export function toolReceiptImageRefs(
  resolver: SessionArtifactResolver,
  owner: string,
  uri: string,
): Array<{ uri: string; hash: string }> {
  if (!TOOL_RECEIPT_URI.test(uri)) return [];
  return receiptMemo(resolver).get(`${owner}\n${uri}`, () => {
    resolver.read(owner, uri, { limit: 1 });
    const filePath = resolver.resolve(owner, uri).absolutePath;
    return { filePath, value: listedImages(fs.readFileSync(filePath)) };
  });
}

/** Reads a receipt's image list off the event loop, so `toolReceiptImageRefs` answers from memory. */
export async function warmToolReceiptImageRefs(
  resolver: SessionArtifactResolver,
  owner: string,
  uri: string,
): Promise<void> {
  if (!TOOL_RECEIPT_URI.test(uri)) return;
  await receiptMemo(resolver).warm(`${owner}\n${uri}`, async () => {
    const { absolutePath, identity, bytes } = await resolver.load(owner, uri);
    return { filePath: absolutePath, identity, value: listedImages(bytes) };
  });
}

function listedImages(bytes: Buffer): Array<{ uri: string; hash: string }> {
  const { value } = decodeArtifactJson(bytes, []);
  if (!isSessionArtifactizedEnvelope(value)) return [];
  const blocks: unknown[] = [...(Array.isArray(value.content) ? value.content : []), ...(value.evidenceImages ?? [])];
  return blocks.flatMap((block) => {
    const image = StoredToolImageRefSchema.safeParse(block);
    return image.success ? [{ uri: image.data.ref, hash: image.data.hash }] : [];
  });
}

/** The image list of each receipt file, per resolver, kept while the receipt file keeps its identity. */
const receiptImageLists = new WeakMap<
  SessionArtifactResolver,
  FileIdentityMemo<Array<{ uri: string; hash: string }>>
>();

function receiptMemo(resolver: SessionArtifactResolver) {
  let listed = receiptImageLists.get(resolver);
  if (!listed) receiptImageLists.set(resolver, (listed = new FileIdentityMemo()));
  return listed;
}

/**
 * A tool image is cited through the receipt that produced it: the receipt carries the call's provenance and brings a
 * reviewer every image it lists. Citing the pixels alone drops both, so a set of references that names a tool image
 * must also name a receipt that lists it.
 */
export function assertImageRefsReceipted(
  resolver: SessionArtifactResolver,
  owner: string,
  refs: readonly string[],
): void {
  const images = refs.filter((uri) => TOOL_IMAGE_URI.test(uri));
  if (!images.length) return;
  const listed = new Set(refs.flatMap((uri) => toolReceiptImageRefs(resolver, owner, uri).map((image) => image.uri)));
  const unlisted = images.filter((uri) => !listed.has(uri));
  if (unlisted.length)
    throw new SessionArtifactError(
      'ARTIFACT_IMAGE_RECEIPT_MISSING',
      `${unlisted.join(', ')} ${unlisted.length === 1 ? 'is' : 'are'} cited without the tool result that produced ${unlisted.length === 1 ? 'it' : 'them'}. Cite the read's Evidence ref (the session://tool-outputs/<call>.json named above its image list) together with the image.`,
    );
}

const listedImagesByOwner = new Map<
  string,
  { receipts: string; images: ReadonlyMap<string, string>; listedBy: ReadonlyMap<string, string> }
>();

/**
 * Every tool image some tool-result receipt of this owner lists, with its hash and the receipt that lists it. Receipts
 * are immutable once written, so the scan is kept until the owner's set of receipts changes; one unreadable receipt
 * contributes nothing.
 */
function scanReceiptImages(resolver: SessionArtifactResolver, owner: string) {
  const receipts = resolver
    .list(owner, 'tool-outputs')
    .filter((uri) => TOOL_RECEIPT_URI.test(uri) && !RDC_RECEIPT_URI.test(uri));
  const key = receipts.join('\n');
  const cached = listedImagesByOwner.get(owner);
  if (cached?.receipts === key) return cached;
  const images = new Map<string, string>();
  const listedBy = new Map<string, string>();
  for (const uri of receipts) {
    try {
      for (const image of toolReceiptImageRefs(resolver, owner, uri)) {
        images.set(image.uri, image.hash);
        if (!listedBy.has(image.uri)) listedBy.set(image.uri, uri);
      }
    } catch {
      // A receipt that cannot be read lists nothing; the image it may have listed stays unreceipted.
    }
  }
  const scanned = { receipts: key, images, listedBy };
  listedImagesByOwner.set(owner, scanned);
  return scanned;
}

/** Every tool image some tool-result receipt of this owner lists, with its hash. */
export function sessionReceiptImages(resolver: SessionArtifactResolver, owner: string): ReadonlyMap<string, string> {
  return scanReceiptImages(resolver, owner).images;
}

/**
 * For each tool image the refs cite without the receipt that produced it, that receipt and its hash, found among the
 * owner's receipts. The caller adds them to the citation, as the receipt check would otherwise ask the model to do; an
 * image no receipt lists is left for that check to name.
 */
export function missingImageReceipts(
  resolver: SessionArtifactResolver,
  owner: string,
  refs: readonly string[],
): Array<{ uri: string; hash: string }> {
  const images = refs.filter((uri) => TOOL_IMAGE_URI.test(uri));
  if (!images.length) return [];
  const listed = new Set(refs.flatMap((uri) => toolReceiptImageRefs(resolver, owner, uri).map((image) => image.uri)));
  const { listedBy } = scanReceiptImages(resolver, owner);
  const receipts = new Set(
    images.flatMap((uri) => (listed.has(uri) || !listedBy.has(uri) ? [] : [listedBy.get(uri)!])),
  );
  return [...receipts].map((uri) => ({ uri, hash: resolver.read(owner, uri, { limit: 1 }).hash }));
}
