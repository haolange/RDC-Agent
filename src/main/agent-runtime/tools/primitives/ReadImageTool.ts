import * as fs from 'fs/promises';
import * as path from 'path';
import { createHash } from 'node:crypto';
import { AppError } from '@shared/errors/appError';
import { assertSafeImageAttachment } from '../../attachments/ConversationAttachmentMaterializer';
import { recordToolImagePreview } from '../../attachments/ToolImagePreviewStore';
import { readImageDimensions } from '../../../runtime/attachmentClassify';
import { assertFileReadBoundary } from '../../../runtime/FileOperationBoundary';
import { safeResolvePath } from '../../../runtime/toolFiles';
import { cropImageRegion, IMAGE_REGION_PARAMETER, imageRegionReceipt, type ImageRegion } from './imageRegion';
import type { AgentTool } from '../../agent/AgentTool';

interface ReadImageParams {
  path: string;
  region?: ImageRegion;
}

interface ReadImageDetails {
  path: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  source?: {
    sha256: string;
    mimeType: string;
    width: number;
    height: number;
    region: ImageRegion;
  };
  imagePreviews?: Array<{
    previewId: string;
    fileName: string;
    mimeType: string;
    width?: number;
    height?: number;
  }>;
}

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/** A region receipt places the crop in its source; a whole read states the source size its header gives. */
function receiptSource(source: ReadImageDetails['source'], size: { width: number; height: number } | null): string {
  if (source) return imageRegionReceipt(source.sha256, source, source.region);
  return size ? ` · size=${size.width}x${size.height}` : '';
}

export const readImageTool: AgentTool<ReadImageParams, ReadImageDetails> = {
  name: 'read_image',
  label: '查看图片',
  description:
    'Read an image (png/jpeg/gif/webp) from the workspace or frozen Knowledge read scope for vision-capable routes. Every read reports the source size in pixels; a region is a rectangle in those pixels, read without writing a file. For declared Knowledge images, use knowledge_read readImageArgs exactly; its relative declarations are not workspace paths. Returns the SHA-256 of exact image-block bytes and, for a region, the source hash and coordinates. Every successful read keeps those pixels and pins the image bytes as a session artifact, listing that image URI and hash for an explicit delegate grant. Non-vision routes and paths outside the effective read scope fail closed.',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description:
          'Workspace-relative path, or absolute path inside the workspace or frozen Knowledge read scope. Use returned readImageArgs for Knowledge images; do not guess a knowledge root.',
      },
      region: IMAGE_REGION_PARAMETER,
    },
    required: ['path'],
  },
  spec: {
    isReadOnly: true,
    concurrency: 'shared',
    isDestructive: false,
    sideEffect: 'none',
    category: 'file',
    requiresApproval: false,
    knowledgeRoots: 'read-access',
    presentation: { pinEvidence: () => true },
  },
  permissionHint: 'readonly',
  effects: { reads: ['path'] },

  async execute(toolCallId, params, signal, _onUpdate, context) {
    if (signal?.aborted) throw new Error('Aborted');
    if (context?.visionInputMode !== 'native') {
      throw new AppError('VISION_INPUT_UNSUPPORTED', 'the selected model route does not accept image attachments.');
    }
    const absolute = safeResolvePath(params.path, undefined, context);
    assertFileReadBoundary(absolute);
    const fileName = path.basename(absolute);
    const extension = path.extname(absolute).toLowerCase();
    const mimeType = extension ? (MIME_BY_EXT[extension] ?? 'application/octet-stream') : null;
    const checked = await assertSafeImageAttachment(absolute, mimeType, fileName);
    const sourceBytes = await fs.readFile(absolute);
    if (signal?.aborted) throw new Error('Aborted');
    // The model sees a resized copy, so it cannot measure the source: each read states the size a region is placed in.
    const sourceSize = readImageDimensions(checked.mimeType, sourceBytes);
    let bytes: Buffer = sourceBytes;
    let outputMimeType = checked.mimeType;
    let outputFileName = fileName;
    let source: ReadImageDetails['source'];
    if (params.region) {
      const cropped = cropImageRegion(sourceBytes, params.region);
      bytes = cropped.bytes;
      outputMimeType = 'image/png';
      outputFileName = `${path.parse(fileName).name}-region.png`;
      source = {
        sha256: createHash('sha256').update(sourceBytes).digest('hex'),
        mimeType: checked.mimeType,
        ...cropped.source,
        region: cropped.region,
      };
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const imagePreviews = context.sessionId
      ? [
          await recordToolImagePreview({
            sessionId: context.sessionId,
            toolCallId,
            fileName: outputFileName,
            bytes,
            mimeType: outputMimeType,
          }),
        ]
      : [];
    return {
      content: [
        {
          type: 'text',
          text: `Viewed image ${outputFileName} (${outputMimeType}, ${bytes.length} bytes) · sha256=${sha256}${receiptSource(source, sourceSize)}`,
        },
        { type: 'image', data: bytes.toString('base64'), mimeType: outputMimeType },
      ],
      details: {
        path: absolute,
        mimeType: outputMimeType,
        bytes: bytes.length,
        sha256,
        ...(source ? { source } : {}),
        imagePreviews,
      },
      // A crop is only checkable against its source, so the source pixels stay beside the receipt for a reviewer.
      ...(source
        ? { evidenceImages: [{ type: 'image', data: sourceBytes.toString('base64'), mimeType: checked.mimeType }] }
        : {}),
    };
  },
};
