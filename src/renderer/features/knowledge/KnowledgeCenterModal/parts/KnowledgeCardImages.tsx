import { useCallback, useState } from 'react';
import { useI18n } from '../../../../i18n';
import { ImageCompare, type ImageCompareSide } from '../../../../ui/ImageCompare';
import { ImageViewer } from '../../../../ui/ImageViewer';
import { groupKnowledgeImages, knowledgeImageRoleLabelKey, type KnowledgeImagePair } from '../knowledgeCardImages';
import { useKnowledgeCardImage } from '../useKnowledgeCardImage';
import { KnowledgeCardImage } from './KnowledgeCardImage';
import type { KnowledgeImageRef } from '@shared/types/knowledge';

interface KnowledgeCardImagesProps {
  spaceId: string;
  images: readonly KnowledgeImageRef[];
  title?: string;
}

function KnowledgeImagePairCompare({
  spaceId,
  pair,
  title,
}: {
  spaceId: string;
  pair: KnowledgeImagePair;
  title?: string;
}) {
  const { t } = useI18n();
  const observed = useKnowledgeCardImage(spaceId, pair.observed.relativePath);
  const reference = useKnowledgeCardImage(spaceId, pair.reference.relativePath);
  const before: ImageCompareSide = {
    label: pair.observed.alt || t('knowledgeCenter.imageBefore'),
    src: observed.status === 'ready' ? observed.dataUrl : undefined,
    failure: observed.status === 'missing' ? t('knowledgeCenter.imageMissing') : undefined,
  };
  const after: ImageCompareSide = {
    label: pair.reference.alt || t('knowledgeCenter.imageAfter'),
    src: reference.status === 'ready' ? reference.dataUrl : undefined,
    failure: reference.status === 'missing' ? t('knowledgeCenter.imageMissing') : undefined,
  };
  return (
    <ImageCompare
      variant="knowledge"
      className="knowledge-card-images-compare"
      title={title || t('knowledgeCenter.imageBefore')}
      before={before}
      after={after}
    />
  );
}

export function KnowledgeCardImages({ spaceId, images, title }: KnowledgeCardImagesProps) {
  const { t } = useI18n();
  const [loaded, setLoaded] = useState<Readonly<Record<string, string>>>({});
  const [opened, setOpened] = useState<string | null>(null);
  const { pairs, singles } = groupKnowledgeImages(images);
  const markReady = useCallback((relativePath: string, url: string) => {
    setLoaded((current) => (current[relativePath] === url ? current : { ...current, [relativePath]: url }));
  }, []);
  const items = singles.flatMap((image) => {
    const src = loaded[image.relativePath];
    if (!src) return [];
    const role = t(knowledgeImageRoleLabelKey(image.role));
    const caption = image.alt && image.alt !== role ? `${role} · ${image.alt}` : role;
    return [{ path: image.relativePath, title: caption, src }];
  });
  const index = items.findIndex((item) => item.path === opened);
  if (images.length === 0) return null;

  return (
    <div className="knowledge-card-images" data-testid="knowledge-card-images">
      {pairs.map((pair) => (
        <KnowledgeImagePairCompare
          key={`${pair.observed.relativePath}:${pair.reference.relativePath}`}
          spaceId={spaceId}
          pair={pair}
          title={title}
        />
      ))}
      {singles.map((image) => (
        <KnowledgeCardImage
          key={image.relativePath}
          spaceId={spaceId}
          relativePath={image.relativePath}
          role={image.role}
          alt={image.alt}
          onReady={markReady}
          onOpen={setOpened}
        />
      ))}
      <ImageViewer
        open={index >= 0}
        items={items}
        index={Math.max(0, index)}
        onIndexChange={(next) => setOpened(items[next].path)}
        onClose={() => setOpened(null)}
      />
    </div>
  );
}
