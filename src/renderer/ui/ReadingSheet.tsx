import { useContext, useEffect, useId, useRef, type ReactNode, type Ref, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ReadingInTab } from '../lib/workspace';
import { cn } from '../lib/cn';
import { isTopOverlayLayer, isStackedOverlayLayer, useOverlayLayer } from '../lib/overlayStack';
import { useModalFocus } from '../lib/useModalFocus';
import { useReadingPanelGeometry } from '../lib/useReadingPanelGeometry';
import { useReadingSheetHeight } from '../lib/useReadingSheetHeight';
import { Chevron } from './Chevron';
import { Icon } from './Icon';
import { IconButton } from './IconButton';
import { usePresence } from './usePresence';
import './ReadingSheet.css';

export interface ReadingSheetProps {
  open: boolean;
  title: ReactNode;
  meta?: ReactNode;
  /** Header actions placed before the close button. */
  actions?: ReactNode;
  /** Notices and errors that must stay visible above the scrolling body. */
  status?: ReactNode;
  children: ReactNode;
  onClose: () => void;
  /** Runs once the exit animation has finished, so the owner can drop the content it kept for the exit. */
  onExited?: () => void;
  closeLabel: string;
  className?: string;
  dataTestId?: string;
  /** Follow intrinsic content size with a bottom-anchored transition in the workbench. */
  animateHeight?: boolean;
  /**
   * `expanded` lifts the sheet off the reading area to nearly the whole window, at the same proportions as the other
   * large reading surfaces; the body stays the same scroller, so the reading position survives the change.
   */
  size?: 'reading' | 'expanded';
  /** What Escape does instead of closing, such as leaving the expanded size first. */
  onEscape?: () => void;
  /** Focus target on close when the control that opened the sheet has since been replaced. */
  fallbackFocusRef?: RefObject<HTMLElement>;
  /** Goes back one page in a sheet that holds a stack of pages; the back button stands before the title only then. */
  back?: { label: string; onClick: () => void };
  /** The title, focusable from script, so a sheet that changes page can move focus to the new page's name. */
  titleRef?: Ref<HTMLHeadingElement>;
  /** The body, the sheet's one scroller, for content that keeps a scroll position of its own per page. */
  bodyRef?: RefObject<HTMLDivElement>;
}

/**
 * The one reading surface over the transcript: it occupies the area above the Composer, grows with its content
 * up to that area, and keeps header and status fixed while the body is the only scroller.
 */
export function ReadingSheet({
  open,
  title,
  meta,
  actions,
  status,
  children,
  onClose,
  onExited,
  closeLabel,
  className,
  dataTestId,
  animateHeight = false,
  size = 'reading',
  onEscape,
  fallbackFocusRef,
  back,
  titleRef,
  bodyRef,
}: ReadingSheetProps) {
  const titleId = useId();
  const sheetRef = useRef<HTMLDivElement>(null);
  const geometry = useReadingPanelGeometry();
  const tab = useContext(ReadingInTab);
  useEffect(() => {
    if (!tab || !open) return;
    // The originating chat control becomes hidden. Keep focus on the tab strip if it was used instead.
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body && isTopOverlayLayer(null)) {
        sheetRef.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [tab, open]);
  useEffect(() => {
    if (!tab || !open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || !isTopOverlayLayer(null)) return;
      if (
        size !== 'expanded' &&
        !sheetRef.current?.contains(document.activeElement) &&
        document.activeElement !== document.body
      )
        return;
      event.preventDefault();
      (onEscape ?? onClose)();
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [tab, open, onEscape, onClose, size]);
  const shown = !tab && open && (geometry.ready || !geometry.anchored);
  const { layerId } = useOverlayLayer(shown, 'layout');
  // Opened over another overlay (a dialog's list), the sheet rises to that overlay's level so what Escape and focus
  // treat as the top layer is also the one on top.
  const stacked = isStackedOverlayLayer(layerId);
  const presence = usePresence(shown, sheetRef, onExited);
  useModalFocus({ open: shown, containerRef: sheetRef, onClose, onEscape, fallbackFocusRef, layerId });
  const contentRef = useRef<HTMLDivElement>(null);
  const expanded = size === 'expanded';
  const animated = presence.mounted && geometry.ready && animateHeight && !expanded;
  useReadingSheetHeight(animated, sheetRef, contentRef, Boolean(status));

  if (typeof document === 'undefined' || (!tab && !presence.mounted)) return null;

  const body = (
    <div
      ref={sheetRef}
      className={cn('ui-reading-sheet', animated && 'is-height-animated', expanded && 'is-expanded', className)}
      role={tab ? 'region' : 'dialog'}
      aria-modal={tab ? undefined : true}
      aria-labelledby={titleId}
      aria-busy="false"
      tabIndex={-1}
      data-testid={dataTestId}
    >
      <header className={cn('ui-reading-sheet-header', back && 'has-back')}>
        {back ? (
          <IconButton className="ui-reading-sheet-back" label={back.label} size="sm" onClick={back.onClick}>
            <Chevron direction="left" size={16} />
          </IconButton>
        ) : null}
        <div className="ui-reading-sheet-heading">
          <h2 id={titleId} ref={titleRef} className="ui-reading-sheet-title" tabIndex={-1}>
            {title}
          </h2>
          {meta ? <div className="ui-reading-sheet-meta">{meta}</div> : null}
        </div>
        <div className="ui-reading-sheet-actions">
          {actions}
          <IconButton label={closeLabel} size="sm" onClick={onClose}>
            <Icon name="close" size={16} />
          </IconButton>
        </div>
      </header>
      {status ? <div className="ui-reading-sheet-status">{status}</div> : null}
      <div className="ui-reading-sheet-body" ref={bodyRef}>
        {animated ? (
          <div className="ui-reading-sheet-content" ref={contentRef}>
            {children}
          </div>
        ) : (
          children
        )}
      </div>
    </div>
  );
  if (tab) return body;
  return createPortal(
    <div
      className={cn('ui-reading-sheet-overlay', !geometry.anchored && 'is-viewport', stacked && 'is-stacked')}
      {...geometry.style}
      data-state={presence.state}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {body}
    </div>,
    document.body,
  );
}
