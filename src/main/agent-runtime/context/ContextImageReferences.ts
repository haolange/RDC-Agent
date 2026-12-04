import * as crypto from 'crypto';
import * as fs from 'fs';
import { AppError } from '@shared/errors/appError';
import { formatSessionArtifactUri } from '../../sessions/artifacts/sessionArtifactContract';
import { sessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';
import { grantDelegatedOutput } from '../../sessions/artifacts/DelegatedArtifactAccess';
import { STORABLE_IMAGE_EXTENSION, storeToolImage, toolArtifactNamespace } from '../tools/ToolImageArtifact';
import type { ImageContent, Message, TextContent } from '../core/types';

/** A context image kept as a session artifact: the file its reference names and the pixels' hash. */
export interface ContextImageReference {
  uri: string;
  hash: string;
  mimeType: string;
  text: string;
}

/**
 * The text an image leaves in a context that no longer carries its pixels: an ended turn in the session journal or an
 * archived compaction source. The same pixels always leave the same text, so a projection of a context that already
 * holds references equals a projection of the one that held the pixels.
 */
export function imageReferenceText(uri: string, hash: string): string {
  return `Image: ${uri} sha256:${hash}. Its pixels are not in this context; call artifact_read with this URI and expectedHash to view it.`;
}

/**
 * Where these pixels live: the receipted tool image that already holds them, else this session's media file. With
 * `store`, a missing media file is written and granted to a delegated scope; without it, only the location is named.
 */
export function referenceContextImage(
  sessionId: string,
  image: ImageContent,
  options: { store: boolean },
): ContextImageReference {
  const extension = STORABLE_IMAGE_EXTENSION[image.mimeType];
  if (!extension)
    throw new AppError('COMPACTION_MEDIA_UNSUPPORTED', `${image.mimeType} cannot be kept as an artifact.`);
  const bytes = Buffer.from(image.data, 'base64');
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const namespace = toolArtifactNamespace(sessionId);
  const toolImage = formatSessionArtifactUri('tool-outputs', `${namespace.prefix}image-${hash}.${extension}`);
  const receipted = fs.existsSync(sessionArtifactResolver.resolve(namespace.owner, toolImage).absolutePath);
  const kind = receipted ? 'image' : 'media';
  const uri = receipted
    ? toolImage
    : formatSessionArtifactUri('tool-outputs', `${namespace.prefix}media-${hash}.${extension}`);
  if (options.store) {
    const stored = storeToolImage(
      sessionArtifactResolver,
      { owner: namespace.owner, namespace: namespace.prefix, kind },
      { extension, mimeType: image.mimeType, bytes },
    );
    grantDelegatedOutput(sessionId, stored.uri, stored.hash);
  }
  return { uri, hash, mimeType: image.mimeType, text: imageReferenceText(uri, hash) };
}

/**
 * An ended turn's messages as the session journal keeps them: each image becomes a reference to its stored pixels.
 * Within a turn the loop sends pixels natively; across turns a model reads them again by reference, so the journal and
 * every later request stay free of base64.
 */
export function externalizeContextImages(sessionId: string, messages: Message[]): Message[] {
  return messages.map((message) => {
    if (typeof message.content === 'string' || !message.content.some(isImageWithPixels)) return message;
    const content = message.content.map((block) =>
      isImageWithPixels(block)
        ? ({ type: 'text', text: referenceContextImage(sessionId, block, { store: true }).text } satisfies TextContent)
        : block,
    );
    return { ...message, content } as Message;
  });
}

function isImageWithPixels(block: { type: string }): block is ImageContent {
  return block.type === 'image' && Boolean((block as ImageContent).data);
}
