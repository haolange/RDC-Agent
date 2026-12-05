import { useCallback, useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { ImageViewer } from '../../ui/ImageViewer';
import { PlainButton } from '../../ui/PlainButton';
import { Skeleton } from '../../ui/Skeleton';
import { usePresentationImage } from '../presentation/usePresentationImage';
import type { FigureImage } from '@shared/types/investigationFigures';

interface ThumbProps {
  sessionId: string;
  image: FigureImage;
  label: string;
  onResolved: (uri: string, src: string | undefined) => void;
  onOpen: () => void;
}

function EvidenceThumb({ sessionId, image, label, onResolved, onOpen }: ThumbProps) {
  const side = usePresentationImage(sessionId, image, label);
  useEffect(() => onResolved(image.uri, side.src), [image.uri, onResolved, side.src]);
  return (
    <li className="investigation-evidence-thumb">
      <PlainButton
        className="investigation-evidence-open"
        aria-label={label}
        aria-haspopup="dialog"
        disabled={!side.src}
        onClick={onOpen}
      >
        {side.src ? (
          <img className="investigation-evidence-image" src={side.src} alt="" draggable={false} />
        ) : side.failure ? (
          <span className="investigation-evidence-failure">{side.failure}</span>
        ) : (
          <Skeleton shape="block" className="investigation-evidence-loading" />
        )}
      </PlainButton>
    </li>
  );
}

/**
 * The images a record's evidence cites, as thumbnails that open together in the image viewer. Cited results whose
 * image list could not be read are counted under the gallery, never dropped in silence.
 */
export function EvidenceImages({
  sessionId,
  images,
  unreadable,
}: {
  sessionId: string;
  images: readonly FigureImage[];
  unreadable: number;
}) {
  const { t } = useI18n();
  const [sources, setSources] = useState<Readonly<Record<string, string | undefined>>>({});
  const [viewing, setViewing] = useState<number | null>(null);
  const onResolved = useCallback(
    (uri: string, src: string | undefined) =>
      setSources((current) => (current[uri] === src ? current : { ...current, [uri]: src })),
    [],
  );
  if (images.length === 0 && unreadable === 0) return null;
  const labelOf = (index: number) => `${t('investigationReader.evidenceImages')} ${index + 1}`;
  return (
    <div className="investigation-evidence-images">
      {images.length > 0 && (
        <ul className="investigation-evidence-grid" aria-label={t('investigationReader.evidenceImages')}>
          {images.map((image, index) => (
            <EvidenceThumb
              key={image.uri}
              sessionId={sessionId}
              image={image}
              label={labelOf(index)}
              onResolved={onResolved}
              onOpen={() => setViewing(index)}
            />
          ))}
        </ul>
      )}
      {unreadable > 0 && (
        <p className="investigation-reader-note" role="note">
          {t('investigationReader.imagesUnreadable', { count: unreadable })}
        </p>
      )}
      <ImageViewer
        open={viewing !== null}
        items={images.map((image, index) => ({ src: sources[image.uri], title: labelOf(index) }))}
        index={viewing ?? 0}
        onIndexChange={setViewing}
        onClose={() => setViewing(null)}
      />
    </div>
  );
}
