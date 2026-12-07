import React from 'react';
import { SettingsSection } from '../parts';
import { useI18n } from '../../../../i18n';
import { CrashFilesField } from './CrashFilesField';
import { PerformanceDiagnosticsField } from './PerformanceDiagnosticsField';
import { RequestSnapshotsField } from './RequestSnapshotsField';

/** Settings › General › Diagnostics and storage: what the app keeps on this computer, and how it is running. */
export const DiagnosticsSettings: React.FC = () => {
  const { t } = useI18n();
  return (
    <SettingsSection variant="rows" title={t('settings.diagnosticsAndStorage')} data-settings-search="diagnostics">
      <CrashFilesField />
      <RequestSnapshotsField />
      <PerformanceDiagnosticsField />
    </SettingsSection>
  );
};
