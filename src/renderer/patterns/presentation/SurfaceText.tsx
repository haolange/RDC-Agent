import { fillPlaceholders } from '@shared/utils/surfaceText';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/cn';
import { formatValue } from '../../lib/valueFormat';
import { Badge, type BadgeTone } from '../../ui/Badge';
import { Icon, type IconName } from '../../ui/Icon';
import { usePresentationSurface } from './presentationSurface';
import type { SurfaceNodeView, SurfaceTone } from '@shared/types/surface';

type NodeOf<T extends SurfaceNodeView['type']> = Extract<SurfaceNodeView, { type: T }>;

const BADGE_TONE: Record<SurfaceTone, BadgeTone> = {
  neutral: 'neutral',
  info: 'accent',
  success: 'success',
  warning: 'warning',
};

const CALLOUT_ICON: Record<SurfaceTone, IconName> = {
  neutral: 'info',
  info: 'info',
  success: 'check',
  warning: 'warning',
};

function useRenderText() {
  const { renderText } = usePresentationSurface();
  if (!renderText) throw new Error('A text component was laid out on a surface that holds no text');
  return renderText;
}

/** Prose with each `{name}` written as its bound value, in the reader's language. */
export function SurfaceText({ view }: { view: NodeOf<'text'> }) {
  const { language } = useI18n();
  const renderText = useRenderText();
  return (
    <>
      {renderText(
        fillPlaceholders(view.markdown, view.values, (bound) => formatValue(language, bound.value, bound.format)),
      )}
    </>
  );
}

export function SurfaceHeading({ view }: { view: NodeOf<'heading'> }) {
  return <h3 className="surface-heading">{view.text}</h3>;
}

/** A highlighted statement; a claim's verification level, drawn by the surface's owner, stands beside its title. */
export function SurfaceCallout({ view }: { view: NodeOf<'callout'> }) {
  const { renderVerification } = usePresentationSurface();
  const renderText = useRenderText();
  return (
    <div className={cn('surface-callout', `is-${view.tone}`)} role="note">
      <Icon name={CALLOUT_ICON[view.tone]} size={16} className="surface-callout-icon" />
      <div className="surface-callout-content">
        <div className="surface-callout-title">
          <span>{view.title}</span>
          {view.verification && renderVerification ? renderVerification(view.verification) : null}
        </div>
        {view.body ? <div className="surface-callout-body">{renderText(view.body)}</div> : null}
      </div>
    </div>
  );
}

export function SurfaceBadges({ view }: { view: NodeOf<'badges'> }) {
  return (
    <div className="surface-badges">
      {view.items.map((item, index) => (
        <Badge key={`${index}:${item.label}`} tone={BADGE_TONE[item.tone]} variant="soft">
          {item.label}
        </Badge>
      ))}
    </div>
  );
}
