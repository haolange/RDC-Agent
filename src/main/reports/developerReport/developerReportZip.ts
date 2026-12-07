import fs from 'fs';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { bareInvestigationHash } from '@shared/types/renderdocInvestigation';
import { sniffRasterImageMime, type RasterImageMime } from '../../media/mediaBytes';
import { sha256Hex } from '../../runtime/contentHash';
import {
  SessionArtifactError,
  SESSION_ARTIFACT_MAX_IMAGE_BYTES,
} from '../../sessions/artifacts/sessionArtifactContract';
import type { SessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';
import type { DeveloperReportDocument } from './developerReportTypes';
import type { FigureImage, InvestigationFigures } from '@shared/types/investigationFigures';

export const DEVELOPER_REPORT_MARKDOWN = 'report.md';

const EXTENSIONS: Record<RasterImageMime, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
};

export interface VerifiedImage {
  extension: string;
  bytes: Uint8Array;
}

/** A filesystem failure for one image (gone, unreadable); anything else is not the image's own failure. */
const isFileError = (error: unknown): boolean =>
  error instanceof SessionArtifactError ||
  (error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string');

/** The image's bytes when they are still exactly the recorded ones and a raster format; null otherwise. */
function readVerified(resolver: SessionArtifactResolver, sessionId: string, image: FigureImage): VerifiedImage | null {
  try {
    const file = resolver.resolve(sessionId, image.uri).absolutePath;
    if (fs.statSync(file).size > SESSION_ARTIFACT_MAX_IMAGE_BYTES) return null;
    const bytes = fs.readFileSync(file);
    if (sha256Hex(bytes) !== bareInvestigationHash(image.expectedHash)) return null;
    const mime = sniffRasterImageMime(new Uint8Array(bytes));
    return mime ? { extension: EXTENSIONS[mime], bytes: new Uint8Array(bytes) } : null;
  } catch (error) {
    if (isFileError(error)) return null;
    throw error;
  }
}

/** Every figure image whose bytes verify, by bare hash; the report marks the others as unreadable. */
export function readFigureImages(
  resolver: SessionArtifactResolver,
  sessionId: string,
  figures: InvestigationFigures,
): Map<string, VerifiedImage> {
  const verified = new Map<string, VerifiedImage>();
  const seen = new Set<string>();
  const images = [...figures.experiments, ...figures.evidence].flatMap((figure) => figure.images);
  for (const image of images) {
    const hash = bareInvestigationHash(image.expectedHash);
    if (seen.has(hash)) continue;
    seen.add(hash);
    const read = readVerified(resolver, sessionId, image);
    if (read) verified.set(hash, read);
  }
  return verified;
}

/** `report.md` at the root, images under `assets/`; images are stored, since they are compressed already. */
export function zipDeveloperReport(
  document: DeveloperReportDocument,
  images: ReadonlyMap<string, VerifiedImage>,
): Uint8Array {
  const entries: Zippable = { [DEVELOPER_REPORT_MARKDOWN]: strToU8(document.markdown) };
  for (const asset of document.assets) {
    const image = images.get(bareInvestigationHash(asset.expectedHash));
    if (image) entries[asset.path] = [image.bytes, { level: 0 }];
  }
  return zipSync(entries, { level: 6 });
}
