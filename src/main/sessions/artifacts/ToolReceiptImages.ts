import * as fs from 'fs';
import { z } from 'zod';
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
const TOOL_IMAGE_URI = /^session:\/\/tool-outputs\/(?:[a-f0-9]{24}-)?image-[a-f0-9]{64}\.[a-z]+$/u;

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
  resolver.read(owner, uri, { limit: 1 });
  const { value } = decodeArtifactJson(fs.readFileSync(resolver.resolve(owner, uri).absolutePath), []);
  if (!isSessionArtifactizedEnvelope(value)) return [];
  const blocks: unknown[] = [...(Array.isArray(value.content) ? value.content : []), ...(value.evidenceImages ?? [])];
  return blocks.flatMap((block) => {
    const image = StoredToolImageRefSchema.safeParse(block);
    return image.success ? [{ uri: image.data.ref, hash: image.data.hash }] : [];
  });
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
