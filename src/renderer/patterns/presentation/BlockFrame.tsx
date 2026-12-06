import { useRef, type ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/cn';
import { CopyButton } from '../../ui/CopyButton';
import { FailureAlert } from '../FailureAlert';
import { usePresentationSurface } from './presentationSurface';
import { useBlockImageCopy } from './useBlockImageCopy';

/**
 * One block's frame: the block itself and, on the reading page in the desktop window, its "copy as image" action in
 * the corner. The capture covers the block's content only; the action hides while it is taken, and it is unavailable
 * (with the reason in its tooltip) while the block is larger than the area it is shown in.
 */
export function BlockFrame({ path, className, children }: { path: string; className?: string; children: ReactNode }) {
  const { t } = useI18n();
  const surface = usePresentationSurface();
  const contentRef = useRef<HTMLDivElement>(null);
  const copier = useBlockImageCopy(contentRef);
  const actions = surface.mode === 'page' && copier.available;
  return (
    <div className={cn('presentation-block', copier.capturing && 'is-capturing')} data-block-path={path}>
      <div ref={contentRef} className={cn('presentation-block-content', className)}>
        {children}
      </div>
      {actions ? (
        <div className="presentation-block-actions">
          <CopyButton
            onCopy={copier.copy}
            label={t('presentation.copyImage')}
            copiedLabel={t('presentation.copied')}
            disabled={!copier.fits}
            disabledLabel={t('presentation.copyTooTall')}
          />
        </div>
      ) : null}
      {copier.failure?.kind === 'too-large' ? (
        <p className="presentation-block-note" role="status">
          {t('presentation.copyTooTall')}
        </p>
      ) : null}
      {copier.failure?.kind === 'failed' ? (
        <FailureAlert reason={copier.failure.reason} contextKey="presentation.copyFailed" />
      ) : null}
    </div>
  );
}
