import { useI18n } from '../../i18n';
import { useMarkdownMedia } from '../Markdown/useMarkdownMedia';
import type { FigureImage } from '@shared/types/investigationFigures';
import type { ImageCompareSide } from '../../ui/ImageCompare';

/**
 * A recorded image as one side of a figure: resolved against the hash the record cited, so bytes that changed since
 * read as unreadable evidence rather than showing different pixels.
 */
export function useFigureImage(sessionId: string, image: FigureImage | undefined, label: string): ImageCompareSide {
  const { t } = useI18n();
  const { media } = useMarkdownMedia(image?.uri, sessionId, image?.expectedHash);
  if (!image) return { label };
  if (media.status === 'ready') return { label, src: media.url };
  if (media.status === 'loading') return { label };
  return { label, failure: t('investigationReader.imageFailed') };
}
