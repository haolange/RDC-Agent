import { useEffect, useRef, useState } from 'react';
import { useElectronApi } from '../../hooks/useElectronApi';
import { useI18n } from '../../i18n';
import { useCopyText } from '../../lib/clipboard';
import { formatDiagnostics, type DiagnosticFact } from '../../patterns/CopyDiagnostics';
import { Button } from '../../ui/Button';
import { useCopyFeedback } from '../../ui/CopyButton';
import { Icon } from '../../ui/Icon';
import { InlineError } from '../../ui/InlineError';
import type { DelegationContentRequest } from '@shared/types/delegationTrace';

type DelegationLocation = Omit<DelegationContentRequest, 'kind' | 'stepId' | 'offset'>;
interface ReceiptField extends Pick<DelegationContentRequest, 'kind' | 'stepId'> {
  label: string;
}

export function DelegationDiagnostics({
  location,
  receipts,
  facts,
}: {
  location: DelegationLocation;
  receipts: readonly ReceiptField[];
  facts?: readonly DiagnosticFact[];
}) {
  const api = useElectronApi();
  const { t } = useI18n();
  const write = useCopyText();
  const reading = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => () => reading.current?.abort(), []);
  const { copied, copy } = useCopyFeedback(async () => {
    if (!api || reading.current) return false;
    const request = new AbortController();
    const isActive = () => !request.signal.aborted;
    reading.current = request;
    setBusy(true);
    setError(false);
    try {
      const diagnosticFacts = [...(facts ?? [])];
      for (const { label, kind, stepId } of receipts) {
        let offset: number | null = 0;
        let value = '';
        while (offset !== null && isActive()) {
          const page = await api.conversation.getDelegationContent({ ...location, kind, stepId, offset });
          value += page.text;
          offset = page.nextOffset;
        }
        diagnosticFacts.push({ label, value });
      }
      if (!isActive()) return false;
      const accepted = await write(formatDiagnostics(diagnosticFacts));
      if (!accepted && isActive()) setError(true);
      return accepted && isActive();
    } catch {
      if (isActive()) setError(true);
      return false;
    } finally {
      reading.current = null;
      if (isActive()) setBusy(false);
    }
  });
  return (
    <div className="work-process-delegation-diagnostics">
      <Button variant="ghost" size="sm" loading={busy} onClick={() => void copy()}>
        {busy ? null : <Icon name={copied ? 'check' : 'copy'} size={14} />}
        {t(copied ? 'app.copied' : 'app.copyDiagnostics')}
      </Button>
      {error ? <InlineError>{t('chat.subagentDiagnosticsUnavailable')}</InlineError> : null}
    </div>
  );
}
