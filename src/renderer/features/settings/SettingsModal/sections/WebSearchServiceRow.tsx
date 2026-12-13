import React, { useState } from 'react';
import { webSearchService } from '@shared/web-search/searchServiceCatalog';
import { useI18n } from '../../../../i18n';
import { Button } from '../../../../ui/Button';
import { Icon } from '../../../../ui/Icon';
import { IconButton } from '../../../../ui/IconButton';
import { InlineError } from '../../../../ui/InlineError';
import { Menu, type MenuItem } from '../../../../ui/Menu';
import { Switch } from '../../../../ui/Switch';
import { WEB_SEARCH_OUTCOME_KEYS, webSearchOutcomeIsOk } from './webSearchSettingsModel';
import type { WebSearchFailure, WebSearchRowCheck } from './useWebSearchSettings';
import type { WebSearchServiceEntry } from '@shared/types/settings';

export interface WebSearchServiceRowProps {
  entry: WebSearchServiceEntry;
  /** Null until the stored-key marks have loaded. */
  hasKey: boolean | null;
  check: WebSearchRowCheck | undefined;
  failure: WebSearchFailure | undefined;
  isFirst: boolean;
  isLast: boolean;
  isOnly: boolean;
  onToggle: (enabled: boolean) => void;
  onMove: (offset: -1 | 1) => void;
  onCheck: () => void;
  onRename: () => void;
  onSetKey: () => void;
  onClearKey: () => void;
  onDelete: () => void;
}

function RowStatus({ check }: { check: WebSearchRowCheck | undefined }) {
  const { t } = useI18n();
  if (!check || check.state === 'checking') return null;
  if (check.state === 'failed') {
    return (
      <InlineError detail={check.failure.detail} data-testid="settings-web-search-check-error">
        {check.failure.sentence}
      </InlineError>
    );
  }
  const text = t(WEB_SEARCH_OUTCOME_KEYS[check.outcome]);
  if (webSearchOutcomeIsOk(check.outcome)) {
    return (
      <span className="settings-web-search-check is-ok" role="status" data-testid="settings-web-search-check-status">
        {text}
      </span>
    );
  }
  return (
    <InlineError detail={check.detail || undefined} data-testid="settings-web-search-check-status">
      {text}
    </InlineError>
  );
}

/** One service in the list: its name, whether it has a key, the last check, and the controls that act on it. */
export const WebSearchServiceRow: React.FC<WebSearchServiceRowProps> = ({
  entry,
  hasKey,
  check,
  failure,
  isFirst,
  isLast,
  isOnly,
  onToggle,
  onMove,
  onCheck,
  onRename,
  onSetKey,
  onClearKey,
  onDelete,
}) => {
  const { t } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const service = webSearchService(entry.kind);
  const takesKey = service.key !== 'none';
  const keyText =
    !takesKey || (service.key === 'optional' && hasKey === false)
      ? t('settings.webSearchKeyNotNeeded')
      : hasKey === null
        ? ''
        : hasKey
          ? t('settings.webSearchKeyStored')
          : t('settings.webSearchKeyNeeded');
  const checking = check?.state === 'checking';
  const items: MenuItem[] = [
    { id: 'rename', label: t('settings.webSearchRename'), onSelect: onRename },
    ...(takesKey
      ? [
          {
            id: 'key',
            label: hasKey ? t('settings.webSearchReplaceKey') : t('settings.webSearchSetKey'),
            onSelect: onSetKey,
          },
        ]
      : []),
    ...(takesKey && hasKey ? [{ id: 'clear-key', label: t('settings.webSearchClearKey'), onSelect: onClearKey }] : []),
    { id: 'delete', label: t('settings.webSearchDelete'), disabled: isOnly, onSelect: onDelete },
  ];

  return (
    <li
      className={`settings-web-search-row${entry.enabled ? '' : ' is-disabled'}`}
      data-testid={`settings-web-search-row-${entry.id}`}
    >
      <div className="settings-web-search-line">
        <span className="settings-web-search-name">
          <strong>{entry.label}</strong>
          <span className="settings-section-description">
            {[entry.label === service.label ? '' : service.label, keyText].filter(Boolean).join(' · ')}
          </span>
        </span>
        <div className="settings-web-search-actions">
          <IconButton label={t('settings.agentHandoffMoveUp')} size="sm" disabled={isFirst} onClick={() => onMove(-1)}>
            <Icon name="arrow-up" size={14} />
          </IconButton>
          <IconButton label={t('settings.agentHandoffMoveDown')} size="sm" disabled={isLast} onClick={() => onMove(1)}>
            <Icon name="arrow-down" size={14} />
          </IconButton>
          <Button
            variant="secondary"
            size="sm"
            loading={checking}
            aria-busy={checking}
            onClick={onCheck}
            data-testid={`settings-web-search-check-${entry.id}`}
          >
            {t('settings.webSearchCheck')}
          </Button>
          <Switch
            checked={entry.enabled}
            aria-label={t('settings.webSearchEnabled', { name: entry.label })}
            onCheckedChange={onToggle}
          />
          <Menu
            open={menuOpen}
            onOpenChange={setMenuOpen}
            align="end"
            label={t('app.moreActions')}
            items={items}
            trigger={
              <IconButton label={t('app.moreActions')} size="sm" aria-haspopup="menu">
                <Icon name="more" size={16} />
              </IconButton>
            }
          />
        </div>
      </div>
      <RowStatus check={check} />
      {failure ? (
        <InlineError detail={failure.detail} data-testid="settings-web-search-row-error">
          {failure.sentence}
        </InlineError>
      ) : null}
    </li>
  );
};
