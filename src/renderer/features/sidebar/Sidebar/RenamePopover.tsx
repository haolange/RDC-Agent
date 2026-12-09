import { useEffect, useRef } from 'react';
import { useI18n } from '../../../i18n';
import { isImeComposing } from '../../../lib/ime';
import { useDismissable } from '../../../lib/useDismissable';
import { useDynStyle } from '../../../lib/useDynStyle';
import { useOverlayLayer } from '../../../lib/overlayStack';
import { Button } from '../../../ui/Button';
import { Input } from '../../../ui/Input';

export interface RenamePopoverProps {
  isBusy: boolean;
  target: { id: string; title: string; titleDraft: string; x: number; y: number };
  onDraftChange: (titleDraft: string) => void;
  onClose: () => void;
  onCommit: () => void;
}

export function RenamePopover({ isBusy, target, onDraftChange, onClose, onCommit }: RenamePopoverProps) {
  const { t } = useI18n();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const { layerId } = useOverlayLayer(true, 'layout');
  const dynStyle = useDynStyle({ top: `${target.y}px`, left: `${target.x}px` });

  useDismissable({ open: true, layerId, inside: () => [surfaceRef.current], onDismiss: onClose });

  useEffect(() => {
    window.addEventListener('resize', onClose);
    return () => window.removeEventListener('resize', onClose);
  }, [onClose]);

  useEffect(() => {
    const origin = document.activeElement;
    inputRef.current?.focus();
    inputRef.current?.select();
    return () => {
      if (origin instanceof HTMLElement && origin.isConnected && document.activeElement === document.body) {
        origin.focus({ preventScroll: true });
      }
    };
  }, [target.id]);

  return (
    <div ref={surfaceRef} className="session-rename-popover" role="dialog" aria-label={target.title} {...dynStyle}>
      <div className="session-rename-popover-title">{target.title}</div>
      <Input
        ref={inputRef}
        type="text"
        aria-label={target.title}
        value={target.titleDraft}
        onChange={(event) => onDraftChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || isImeComposing(event)) return;
          event.preventDefault();
          onCommit();
        }}
        maxLength={80}
        disabled={isBusy}
      />
      <div className="session-rename-popover-actions">
        <Button variant="secondary" size="sm" onClick={onClose} disabled={isBusy}>
          {t('sidebar.cancel')}
        </Button>
        <Button variant="primary" size="sm" onClick={onCommit} disabled={isBusy}>
          {t('sidebar.save')}
        </Button>
      </div>
    </div>
  );
}
