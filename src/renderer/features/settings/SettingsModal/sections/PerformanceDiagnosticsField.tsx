import React, { useCallback } from 'react';
import { Button } from '../../../../ui/Button';
import { useCopyFeedback } from '../../../../ui/CopyButton';
import { useCopyText } from '../../../../lib/clipboard';
import { formatDiagnostics } from '../../../../patterns/CopyDiagnostics';
import { readPerformanceDiagnostics } from '../../../../platform/performanceDiagnostics';
import { notify } from '../../../../stores/notificationStore';
import { SettingsField } from '../parts';
import { useI18n } from '../../../../i18n';
import { performanceDiagnosticsFacts } from './performanceDiagnosticsFacts';

/** Main-thread stalls, disk writes and memory since launch, measured when copied and never shown on screen. */
export const PerformanceDiagnosticsField: React.FC = () => {
  const { t } = useI18n();
  const copyText = useCopyText();
  const copyDiagnostics = useCallback(async () => {
    try {
      return await copyText(formatDiagnostics(performanceDiagnosticsFacts(await readPerformanceDiagnostics())));
    } catch (error) {
      notify.failure(error, t, 'settings.performanceDiagnosticsFailed');
      return false;
    }
  }, [copyText, t]);
  const { copied, copy } = useCopyFeedback(copyDiagnostics);
  return (
    <SettingsField
      layout="row"
      label={t('settings.performanceDiagnostics')}
      description={t('settings.performanceDiagnosticsHint')}
      search="performance-diagnostics"
      testId="settings-performance-diagnostics"
    >
      <Button size="sm" variant="secondary" onClick={() => void copy()}>
        {copied ? t('app.copied') : t('app.copyDiagnostics')}
      </Button>
    </SettingsField>
  );
};
