import React, { useCallback } from 'react';
import { Button } from '../../../../ui/Button';
import { formatBytes } from '../../../../lib/formatBytes';
import { notify } from '../../../../stores/notificationStore';
import { clearRequestSnapshots, readRequestSnapshotUsage } from '../../../../platform/requestSnapshots';
import { SettingsField } from '../parts';
import { useI18n } from '../../../../i18n';
import { useStoredFilesSummary } from './useStoredFilesSummary';

/** What every session's stored requests occupy, with one action to delete them; nothing deletes them on its own. */
export const RequestSnapshotsField: React.FC = () => {
  const { t, language } = useI18n();
  const onClearFailed = useCallback(
    (error: unknown) => notify.failure(error, t, 'settings.requestSnapshotsClearFailed'),
    [t],
  );
  const { summary, clearing, clear } = useStoredFilesSummary(
    readRequestSnapshotUsage,
    clearRequestSnapshots,
    onClearFailed,
  );
  const description = !summary
    ? '—'
    : summary.bytes === 0
      ? t('settings.requestSnapshotsNone')
      : t('settings.requestSnapshotsSummary', { size: formatBytes(summary.bytes, language) });
  return (
    <SettingsField
      layout="row"
      label={t('settings.requestSnapshots')}
      description={description}
      search="request-snapshots"
      testId="settings-request-snapshots"
    >
      <Button
        size="sm"
        variant="secondary"
        loading={clearing}
        disabled={!summary || summary.bytes === 0 || clearing}
        onClick={() => void clear()}
      >
        {t('settings.requestSnapshotsClear')}
      </Button>
    </SettingsField>
  );
};
