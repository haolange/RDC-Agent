import React, { useState } from 'react';
import { useI18n } from '../../../../i18n';
import { Button } from '../../../../ui/Button';
import { Icon } from '../../../../ui/Icon';
import { InlineError } from '../../../../ui/InlineError';
import { WebSearchEntryDialog, type WebSearchDialogMode, type WebSearchDialogValues } from './WebSearchEntryDialog';
import { WebSearchServiceRow } from './WebSearchServiceRow';
import { canAddWebSearchService } from './webSearchSettingsModel';
import type { useWebSearchSettings } from './useWebSearchSettings';

interface WebSearchSettingsFieldsProps {
  search: ReturnType<typeof useWebSearchSettings>;
}

/** The ordered list of web search services: the first usable row answers, the others stand by. */
export const WebSearchSettingsFields: React.FC<WebSearchSettingsFieldsProps> = ({ search }) => {
  const { t } = useI18n();
  const [dialog, setDialog] = useState<WebSearchDialogMode | null>(null);
  const { services } = search;

  const submit = async (values: WebSearchDialogValues) => {
    if (!dialog) return;
    if (dialog.mode === 'add') await search.add(values.kind, values.label, values.key || null);
    else if (dialog.mode === 'rename') await search.rename(dialog.entry.id, values.label);
    else await search.setKey(dialog.entry.id, values.key);
  };

  return (
    <section
      className="settings-local-tool-form settings-web-search"
      data-testid="settings-web-search"
      data-settings-search="web-search"
    >
      <ul className="settings-web-search-list" aria-label={t('settings.webSearchTitle')}>
        {services.map((entry, index) => (
          <WebSearchServiceRow
            key={entry.id}
            entry={entry}
            hasKey={search.keyIds ? search.keyIds.has(entry.id) : null}
            check={search.checks[entry.id]}
            failure={search.rowFailures[entry.id]}
            isFirst={index === 0}
            isLast={index === services.length - 1}
            isOnly={services.length === 1}
            onToggle={(enabled) => void search.setEnabled(entry.id, enabled)}
            onMove={(offset) => void search.move(index, offset)}
            onCheck={() => void search.check(entry.id)}
            onRename={() => setDialog({ mode: 'rename', entry })}
            onSetKey={() => setDialog({ mode: 'key', entry })}
            onClearKey={() => void search.clearKey(entry.id)}
            onDelete={() => void search.remove(entry.id)}
          />
        ))}
      </ul>
      {search.listFailure ? (
        <InlineError detail={search.listFailure.detail} data-testid="settings-web-search-error">
          {search.listFailure.sentence}
        </InlineError>
      ) : null}
      <div className="settings-web-search-footer">
        <Button
          variant="secondary"
          size="sm"
          disabled={!canAddWebSearchService(services.length)}
          onClick={() => setDialog({ mode: 'add' })}
          data-testid="settings-web-search-add"
        >
          <Icon name="plus" size={14} />
          {t('settings.webSearchAdd')}
        </Button>
      </div>
      {dialog ? (
        <WebSearchEntryDialog
          target={dialog}
          defaultLabel={search.defaultLabel}
          onSubmit={submit}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </section>
  );
};
