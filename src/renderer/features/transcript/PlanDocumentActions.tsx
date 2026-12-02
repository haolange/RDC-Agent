import { useCallback, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { usePlanReviewActions } from './usePlanReviewActions';
import type { PlanReadRequest } from '@shared/types/planReview';
import './plan-document-actions.css';

/**
 * Download, save, and copy for one verified plan. The reader and the expanded reply card share this set;
 * a folded excerpt does not.
 */
export function usePlanDocumentCommands(request: PlanReadRequest | null, markdown: string, loading: boolean) {
  const { t } = useI18n();
  const { copyPlan, saveToProject, exportPlan } = usePlanReviewActions();
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<unknown>(null);

  const run = useCallback(async (action: () => Promise<boolean>, message: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    setFailure(null);
    try {
      if (await action()) setNotice(message);
    } catch (reason) {
      setFailure(reason);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  const exportDisabled = busy || loading || markdown.length === 0 || request === null;
  const copyDisabled = busy || markdown.length === 0;
  const exportFile = () => {
    if (request === null) return;
    void run(() => exportPlan(request), t('chat.planReviewExported'));
  };
  const saveFile = () => {
    if (request === null) return;
    void run(() => saveToProject(request), t('chat.planReviewSaved'));
  };
  const copyFile = () => {
    if (markdown.length === 0) return;
    void run(() => copyPlan(markdown), t('chat.planReviewCopied'));
  };

  const buttons = (
    <>
      <IconButton
        label={t('chat.planReviewExport')}
        data-tooltip={t('chat.planReviewExport')}
        size="sm"
        disabled={exportDisabled}
        onClick={exportFile}
      >
        <Icon name="upload" size={14} />
      </IconButton>
      <IconButton
        label={t('chat.planReviewSave')}
        data-tooltip={t('chat.planReviewSave')}
        size="sm"
        disabled={exportDisabled}
        onClick={saveFile}
      >
        <Icon name="folder" size={14} />
      </IconButton>
      <IconButton
        label={t('chat.planReviewCopy')}
        data-tooltip={t('chat.planReviewCopy')}
        size="sm"
        disabled={copyDisabled}
        onClick={copyFile}
      >
        <Icon name="copy" size={14} />
      </IconButton>
    </>
  );

  return { buttons, notice, failure, busy, run };
}
