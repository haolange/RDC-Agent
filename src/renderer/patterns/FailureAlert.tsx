import { useI18n, type TranslationKey } from '../i18n';
import { humanizeError } from '../i18n/humanizeError';
import { errorDetail } from '../lib/errorDetail';
import { InlineError } from '../ui/InlineError';

/**
 * A failure as one human sentence: the coded failure's own copy, else the caller's context copy. The technical text
 * leaves only through "Copy details".
 */
export function FailureAlert({
  reason,
  contextKey,
  className,
  onRetry,
}: {
  reason?: unknown;
  contextKey: TranslationKey;
  className?: string;
  /** A recovery that acts on the cause, e.g. reading again. */
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  return (
    <InlineError
      className={className}
      detail={reason === undefined ? undefined : errorDetail(reason)}
      onRetry={onRetry}
    >
      {humanizeError(reason, t, contextKey)}
    </InlineError>
  );
}
