import React, { useId, useState } from 'react';
import {
  WEB_SEARCH_SERVICES,
  webSearchService,
  type WebSearchServiceKind,
} from '@shared/web-search/searchServiceCatalog';
import { useI18n } from '../../../../i18n';
import { errorDetails, humanizeError } from '../../../../i18n/humanizeError';
import { formatDiagnostics } from '../../../../patterns/CopyDiagnostics';
import { Button } from '../../../../ui/Button';
import { InlineError } from '../../../../ui/InlineError';
import { Input } from '../../../../ui/Input';
import { Select } from '../../../../ui/Select';
import { TaskDialog } from '../../../../ui/TaskDialog';
import { SettingsField } from '../parts';
import type { WebSearchServiceEntry } from '@shared/types/settings';

export type WebSearchDialogMode =
  { mode: 'add' } | { mode: 'rename'; entry: WebSearchServiceEntry } | { mode: 'key'; entry: WebSearchServiceEntry };

export interface WebSearchDialogValues {
  kind: WebSearchServiceKind;
  label: string;
  key: string;
}

interface WebSearchEntryDialogProps {
  target: WebSearchDialogMode;
  defaultLabel: (kind: WebSearchServiceKind) => string;
  onSubmit: (values: WebSearchDialogValues) => Promise<void>;
  onClose: () => void;
}

/** One small form for the three edits that need typing: a new row, a row's name, or a row's key. */
export const WebSearchEntryDialog: React.FC<WebSearchEntryDialogProps> = ({
  target,
  defaultLabel,
  onSubmit,
  onClose,
}) => {
  const { t } = useI18n();
  const formId = useId();
  const initialKind = target.mode === 'add' ? (WEB_SEARCH_SERVICES[0]?.kind ?? 'exa') : target.entry.kind;
  const [kind, setKind] = useState<WebSearchServiceKind>(initialKind);
  const [label, setLabel] = useState<string | null>(target.mode === 'rename' ? target.entry.label : null);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ sentence: string; detail: string } | null>(null);

  const keyPolicy = webSearchService(kind).key;
  const showName = target.mode !== 'key';
  const showKey = target.mode === 'key' || (target.mode === 'add' && keyPolicy !== 'none');
  const name = label ?? defaultLabel(kind);
  const keyRequired = target.mode === 'key' || keyPolicy === 'required';
  const valid = (!showName || name.trim().length > 0) && (!keyRequired || !showKey || key.trim().length > 0);

  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await onSubmit({ kind, label: name.trim(), key: showKey ? key.trim() : '' });
      onClose();
    } catch (error) {
      setFailure({ sentence: humanizeError(error, t), detail: formatDiagnostics(errorDetails(error)) });
      setBusy(false);
    }
  };

  const title =
    target.mode === 'add'
      ? t('settings.webSearchAdd')
      : target.mode === 'rename'
        ? t('settings.webSearchRename')
        : t('settings.webSearchSetKey');

  return (
    <TaskDialog
      open
      size="sm"
      title={title}
      closeLabel={t('settings.cancel')}
      busy={busy}
      onClose={onClose}
      dataTestId="settings-web-search-dialog"
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t('settings.cancel')}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            disabled={!valid}
            loading={busy}
            data-testid="settings-web-search-dialog-submit"
          >
            {target.mode === 'add' ? t('settings.add') : t('settings.save')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="settings-web-search-form"
        onSubmit={(event) => {
          event.preventDefault();
          // The dialog renders in a portal, but React still bubbles its submit to the Tools form around the section.
          event.stopPropagation();
          void submit();
        }}
      >
        {target.mode === 'add' ? (
          <SettingsField label={t('settings.webSearchService')} layout="stack">
            <Select
              dataTestId="settings-web-search-kind"
              ariaLabel={t('settings.webSearchService')}
              value={kind}
              onChange={(value) => setKind(value as WebSearchServiceKind)}
              options={WEB_SEARCH_SERVICES.map((service) => ({ value: service.kind, label: service.label }))}
            />
          </SettingsField>
        ) : null}
        {showName ? (
          <SettingsField label={t('settings.webSearchName')} htmlFor={`${formId}-name`} layout="stack">
            <Input
              id={`${formId}-name`}
              data-testid="settings-web-search-name"
              value={name}
              maxLength={80}
              autoFocus={target.mode === 'rename'}
              onChange={(event) => setLabel(event.currentTarget.value)}
            />
          </SettingsField>
        ) : null}
        {showKey ? (
          <SettingsField label={t('settings.webSearchKey')} htmlFor={`${formId}-key`} layout="stack">
            <Input
              id={`${formId}-key`}
              data-testid="settings-web-search-key"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={key}
              autoFocus={target.mode === 'key'}
              onChange={(event) => setKey(event.currentTarget.value)}
            />
          </SettingsField>
        ) : null}
        {failure ? (
          <InlineError detail={failure.detail} data-testid="settings-web-search-dialog-error">
            {failure.sentence}
          </InlineError>
        ) : null}
      </form>
    </TaskDialog>
  );
};
