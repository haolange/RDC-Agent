import { useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { cn } from '../lib/cn';
import { useDynStyle } from '../lib/useDynStyle';
import { useUiLabels } from '../lib/useUiLabels';
import { Chevron } from './Chevron';
import { Icon } from './Icon';
import { IconButton } from './IconButton';
import { ImageViewer, type ImageViewerItem } from './ImageViewer';
import { PlainButton } from './PlainButton';
import { Skeleton } from './Skeleton';
import { Tabs } from './Tabs';
import {
  availableCompareModes,
  dividerKeyPosition,
  imageSizesMatch,
  pointerDividerPosition,
  type ImageCompareMode,
  type ImageSize,
} from './imageCompareModel';
import './ImageCompare.css';

export interface ImageCompareSide {
  /** Caption the owner chose, e.g.「基线」; also the corner tag over the image. */
  label: string;
  /** Resolved image source; absent while it loads or once it failed. */
  src?: string;
  /** Why the image cannot be shown, in the owner's words; replaces the image with this line. */
  failure?: string;
}

export interface ImageCompareProps {
  before: ImageCompareSide;
  after: ImageCompareSide;
  diff?: ImageCompareSide;
  /** The image after the change was rolled back, compared against `before`. */
  restored?: ImageCompareSide;
  /** Names the pair in the image viewer, e.g.「头发修复前后」. */
  title: string;
  /** `thumbnail` shows the two images small and side by side with no controls; a click opens the viewer. */
  variant?: 'full' | 'thumbnail';
  className?: string;
}

interface FrameProps {
  side: ImageCompareSide;
  onSize?: (size: ImageSize) => void;
}

function CompareFrame({ side, onSize }: FrameProps) {
  if (side.failure) return <span className="ui-image-compare-failure">{side.failure}</span>;
  if (!side.src) return <Skeleton shape="block" className="ui-image-compare-loading" />;
  return (
    <img
      className="ui-image-compare-image"
      src={side.src}
      alt={side.label}
      draggable={false}
      onLoad={(event) =>
        onSize?.({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })
      }
    />
  );
}

interface SideBySideProps {
  sides: readonly ImageCompareSide[];
  onOpen: (index: number) => void;
  onSize?: (index: number, size: ImageSize) => void;
  openLabel: (title: string) => string;
}

function CompareSideBySide({ sides, onOpen, onSize, openLabel }: SideBySideProps) {
  return (
    <div className="ui-image-compare-side">
      {sides.map((side, index) => (
        <figure key={`${index}:${side.label}`} className="ui-image-compare-cell">
          <PlainButton
            className="ui-image-compare-open"
            aria-label={openLabel(side.label)}
            disabled={!side.src}
            onClick={() => onOpen(index)}
          >
            <CompareFrame side={side} onSize={onSize ? (size) => onSize(index, size) : undefined} />
          </PlainButton>
          <figcaption className="ui-image-compare-caption">{side.label}</figcaption>
        </figure>
      ))}
    </div>
  );
}

interface SliderProps {
  before: ImageCompareSide;
  after: ImageCompareSide;
  onOpen: () => void;
  onSize: (index: number, size: ImageSize) => void;
}

function CompareSlider({ before, after, onOpen, onSize }: SliderProps) {
  const labels = useUiLabels().imageCompare;
  const [position, setPosition] = useState(50);
  const stageRef = useRef<HTMLDivElement>(null);
  const positionStyle = useDynStyle({ '--ui-image-compare-position': `${position}%` });
  const ready = Boolean(before.src && after.src);

  const moveTo = (event: ReactPointerEvent<HTMLDivElement>) => {
    const stage = stageRef.current;
    if (stage) setPosition(pointerDividerPosition(event.clientX, stage.getBoundingClientRect()));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = dividerKeyPosition(position, event.key, event.shiftKey);
    if (next === null) return;
    event.preventDefault();
    setPosition(next);
  };

  if (!ready) return <CompareSideBySide sides={[before, after]} onOpen={onOpen} openLabel={labels.open} />;
  return (
    <div className="ui-image-compare-slider">
      <div
        ref={stageRef}
        className="ui-image-compare-stage"
        {...positionStyle}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          moveTo(event);
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) moveTo(event);
        }}
      >
        <CompareFrame side={before} onSize={(size) => onSize(0, size)} />
        <div className="ui-image-compare-overlay">
          <CompareFrame side={after} onSize={(size) => onSize(1, size)} />
        </div>
        <span className="ui-image-compare-tag is-before">{before.label}</span>
        <span className="ui-image-compare-tag is-after">{after.label}</span>
        <div
          className="ui-image-compare-divider"
          role="slider"
          tabIndex={0}
          aria-label={labels.divider}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(position)}
          aria-valuetext={`${before.label} ${Math.round(position)}% · ${after.label} ${Math.round(100 - position)}%`}
          onKeyDown={onKeyDown}
        >
          <span className="ui-image-compare-handle" aria-hidden="true">
            <Chevron direction="left" size={12} />
            <Chevron direction="right" size={12} />
          </span>
        </div>
      </div>
      <IconButton className="ui-image-compare-expand" size="sm" label={labels.open(before.label)} onClick={onOpen}>
        <Icon name="expand" size={14} />
      </IconButton>
    </div>
  );
}

/**
 * Two renders of the same moment compared: a wipe slider when the pixel sizes match, side by side otherwise, plus
 * the difference image and the restored render when the owner has them. Any image opens the shared viewer.
 */
export function ImageCompare({ before, after, diff, restored, title, variant = 'full', className }: ImageCompareProps) {
  const labels = useUiLabels().imageCompare;
  const [sizes, setSizes] = useState<readonly (ImageSize | undefined)[]>([]);
  const [chosenMode, setChosenMode] = useState<ImageCompareMode>('slider');
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);

  const sizesMatch = imageSizesMatch(sizes[0], sizes[1]);
  const modes = availableCompareModes({ sizesMatch, hasDiff: Boolean(diff), hasRestored: Boolean(restored) });
  const mode = modes.includes(chosenMode) ? chosenMode : 'side';
  const viewerSides = [before, after, ...(diff ? [diff] : []), ...(restored ? [restored] : [])];
  const viewerItems: ImageViewerItem[] = viewerSides.map((side) => ({
    src: side.src,
    title: `${title} · ${side.label}`,
  }));
  const recordSize = (index: number, size: ImageSize) =>
    setSizes((current) => {
      const previous = current[index];
      if (previous && previous.width === size.width && previous.height === size.height) return current;
      const next = [...current];
      next[index] = size;
      return next;
    });
  const openSide = (side: ImageCompareSide) => setViewerIndex(Math.max(0, viewerSides.indexOf(side)));

  const modeLabel: Record<ImageCompareMode, string> = {
    slider: labels.slider,
    side: labels.sideBySide,
    diff: labels.diff,
    restored: labels.restored,
  };

  return (
    <div className={cn('ui-image-compare', variant === 'thumbnail' && 'is-thumbnail', className)}>
      {variant === 'thumbnail' ? (
        <CompareSideBySide sides={[before, after]} onOpen={(index) => setViewerIndex(index)} openLabel={labels.open} />
      ) : (
        <>
          {modes.length > 1 && (
            <Tabs
              variant="segmented"
              label={labels.mode}
              value={mode}
              onChange={(id) => setChosenMode(id as ImageCompareMode)}
              tabs={modes.map((id) => ({ id, label: modeLabel[id] }))}
            />
          )}
          {mode === 'slider' && (
            <CompareSlider before={before} after={after} onOpen={() => setViewerIndex(0)} onSize={recordSize} />
          )}
          {mode === 'side' && (
            <CompareSideBySide
              sides={[before, after]}
              onOpen={(index) => setViewerIndex(index)}
              onSize={recordSize}
              openLabel={labels.open}
            />
          )}
          {mode === 'diff' && diff && (
            <CompareSideBySide sides={[diff]} onOpen={() => openSide(diff)} openLabel={labels.open} />
          )}
          {mode === 'restored' && restored && (
            <CompareSideBySide
              sides={[before, restored]}
              onOpen={(index) => openSide(index === 0 ? before : restored)}
              openLabel={labels.open}
            />
          )}
          {sizesMatch === false && <p className="ui-image-compare-note">{labels.sizeMismatch}</p>}
        </>
      )}
      <ImageViewer
        open={viewerIndex !== null}
        items={viewerItems}
        index={viewerIndex ?? 0}
        onIndexChange={setViewerIndex}
        onClose={() => setViewerIndex(null)}
      />
    </div>
  );
}
