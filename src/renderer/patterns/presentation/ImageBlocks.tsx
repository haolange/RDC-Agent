import { useState } from 'react';
import { useI18n } from '../../i18n';
import { useDynStyle } from '../../lib/useDynStyle';
import { ImageCompare } from '../../ui/ImageCompare';
import { ImageViewer } from '../../ui/ImageViewer';
import { PlainButton } from '../../ui/PlainButton';
import { Skeleton } from '../../ui/Skeleton';
import { usePresentationSurface } from './presentationSurface';
import { usePresentationImage } from './usePresentationImage';
import type { ImageRegion } from '@shared/types/presentationBlocks';
import type { SurfaceNodeView } from '@shared/types/surface';

type ImageView = Extract<SurfaceNodeView, { type: 'image' }>;
type ImageCompareView = Extract<SurfaceNodeView, { type: 'imageCompare' }>;

/**
 * The image, or only its region: the frame takes the region's proportions at once, and the image is placed under it
 * once its own width is known, so nothing shifts as it loads.
 */
function RegionImage({ src, region }: { src: string; region: ImageRegion | undefined }) {
  const [naturalWidth, setNaturalWidth] = useState<number | null>(null);
  const frame = useDynStyle(region ? { 'aspect-ratio': `${region.width} / ${region.height}` } : {});
  const placed = useDynStyle(
    region && naturalWidth
      ? {
          width: `${(naturalWidth / region.width) * 100}%`,
          left: `${(-region.x / region.width) * 100}%`,
          top: `${(-region.y / region.height) * 100}%`,
        }
      : {},
  );
  if (!region) return <img className="presentation-image" src={src} alt="" draggable={false} />;
  return (
    <span className="presentation-image-region" {...frame}>
      <img
        className="presentation-image-placed"
        src={src}
        alt=""
        draggable={false}
        onLoad={(event) => setNaturalWidth(event.currentTarget.naturalWidth)}
        {...placed}
      />
    </span>
  );
}

/** One cited image with its caption; a click opens the whole image in the viewer. */
export function ImageBlock({ view }: { view: ImageView }) {
  const { sessionId } = usePresentationSurface();
  const side = usePresentationImage(sessionId, view.image, view.caption);
  const [viewing, setViewing] = useState(false);
  return (
    <figure className="presentation-figure presentation-image-figure">
      <PlainButton
        className="presentation-image-open"
        aria-label={view.caption}
        aria-haspopup="dialog"
        disabled={!side.src}
        onClick={() => setViewing(true)}
      >
        {side.src ? (
          <RegionImage src={side.src} region={view.region} />
        ) : side.failure ? (
          <span className="presentation-image-failure">{side.failure}</span>
        ) : (
          <Skeleton shape="block" className="presentation-image-loading" />
        )}
      </PlainButton>
      <figcaption className="presentation-block-caption">{view.caption}</figcaption>
      <ImageViewer
        open={viewing}
        items={[{ src: side.src, title: view.caption }]}
        index={0}
        onIndexChange={() => undefined}
        onClose={() => setViewing(false)}
      />
    </figure>
  );
}

/**
 * A before and an after image of the same view, compared in place, with the difference image when one was cited; a
 * compact surface shows the pair small, and the viewer compares them.
 */
export function ImageCompareBlock({ view }: { view: ImageCompareView }) {
  const { t } = useI18n();
  const { sessionId, mode } = usePresentationSurface();
  const thumbnail = mode === 'card';
  const before = usePresentationImage(sessionId, view.before, t('presentation.before'));
  const after = usePresentationImage(sessionId, view.after, t('presentation.after'));
  const diff = usePresentationImage(sessionId, view.diff, t('app.imageCompare.diff'));
  return (
    <figure className="presentation-figure">
      {thumbnail ? null : <div className="presentation-block-title">{view.title}</div>}
      <ImageCompare
        title={view.title}
        variant={thumbnail ? 'thumbnail' : 'full'}
        before={before}
        after={after}
        diff={view.diff ? diff : undefined}
      />
      {view.caption && !thumbnail ? (
        <figcaption className="presentation-block-caption">{view.caption}</figcaption>
      ) : null}
    </figure>
  );
}
