import React from 'react';
import { usePresence } from '../../ui/usePresence';
import { Reveal } from '../../ui/Reveal';
import { Chevron } from '../../ui/Chevron';
import { PlainButton } from '../../ui/PlainButton';
import { WorkRowTitle } from './WorkRowTitle';

export const FadingPreview: React.FC<{ text: string; hidden?: boolean }> = ({ text, hidden }) => {
  const ref = React.useRef<HTMLSpanElement>(null);
  const presence = usePresence(!hidden, ref);
  const [clipped, setClipped] = React.useState(false);
  React.useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setClipped(element.scrollWidth > element.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text, presence.mounted]);
  if (!presence.mounted) return null;
  return (
    <span
      ref={ref}
      data-state={presence.state}
      aria-hidden={hidden || undefined}
      className={`work-disclosure-preview${clipped ? ' is-clipped' : ''}`}
    >
      {text}
    </span>
  );
};

export const WorkDisclosure: React.FC<{
  title: string;
  preview?: string;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
  meta?: string;
  disabled?: boolean;
  pending?: boolean;
  variant?: 'section' | 'fold' | 'inline';
  bodyClassName?: string;
}> = ({
  title,
  preview = '',
  open,
  onToggle,
  children,
  meta,
  disabled,
  pending,
  variant = 'section',
  bodyClassName,
}) => {
  const contentId = React.useId();
  const heading = (
    <>
      {disabled ? <span className="work-disclosure-label">{title}</span> : <WorkRowTitle text={title} wrap />}
      {!meta && !preview ? null : meta && open && !pending && !disabled ? (
        <span className="work-disclosure-meta">{meta}</span>
      ) : (
        <FadingPreview text={preview} hidden={open && !pending && !disabled} />
      )}
      {!disabled ? <Chevron open={open} size={12} className="work-process-row-caret" /> : null}
    </>
  );
  return (
    <section
      className={`work-disclosure variant-${variant}${open ? ' is-open' : ''}`}
      data-locate={!disabled || undefined}
    >
      {disabled ? (
        <div className="work-disclosure-header is-disabled">{heading}</div>
      ) : (
        <PlainButton
          className="work-disclosure-header"
          aria-expanded={open}
          aria-busy={pending || undefined}
          aria-controls={contentId}
          onClick={onToggle}
        >
          {heading}
        </PlainButton>
      )}
      <Reveal open={open && !disabled && !pending}>
        <div id={contentId} className={`work-disclosure-body${bodyClassName ? ` ${bodyClassName}` : ''}`}>
          {children}
        </div>
      </Reveal>
    </section>
  );
};
