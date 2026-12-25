import { promises as fs } from 'node:fs';
import { NATIVE_IMAGE_MIME_TYPES } from '../runtime/attachmentClassify';
import { resizeAttachmentThumbnail, toDataUrl } from '../runtime/attachmentPreview';
import { resolveWithinRoot } from './knowledgeFs';
import { isSafeKnowledgeImageRelative, knowledgeImageMime } from './knowledgeImages';
import type { KnowledgeSpace } from '@shared/types/knowledge';

export const KNOWLEDGE_IMAGE_MISSING = 'KNOWLEDGE_IMAGE_MISSING';
export const KNOWLEDGE_IMAGE_DENIED = 'KNOWLEDGE_IMAGE_DENIED';

export async function readKnowledgeImagePreview(input: {
  spaces: KnowledgeSpace[];
  spaceId: string;
  relativePath: string;
}): Promise<{ dataUrl: string | null; error?: string }> {
  const space = input.spaces.find((entry) => entry.spaceId === input.spaceId);
  if (!space) return { dataUrl: null, error: KNOWLEDGE_IMAGE_DENIED };
  if (!isSafeKnowledgeImageRelative(input.relativePath)) {
    return { dataUrl: null, error: KNOWLEDGE_IMAGE_DENIED };
  }
  const mimeType = knowledgeImageMime(input.relativePath);
  if (!mimeType || !NATIVE_IMAGE_MIME_TYPES.has(mimeType)) {
    return { dataUrl: null, error: KNOWLEDGE_IMAGE_DENIED };
  }
  try {
    const absolute = await resolveWithinRoot(space.rootPath, input.relativePath);
    // The same pixels feed both the comparison and its viewer. Keep detail beyond a file thumbnail.
    const preview = resizeAttachmentThumbnail(await fs.readFile(absolute), mimeType, 1600);
    return { dataUrl: toDataUrl(preview.data, preview.mimeType) };
  } catch {
    return { dataUrl: null, error: KNOWLEDGE_IMAGE_MISSING };
  }
}
