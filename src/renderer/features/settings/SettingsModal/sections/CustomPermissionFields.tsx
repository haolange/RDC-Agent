import React, { useEffect, useRef } from 'react';
import { useI18n, type TranslationKey } from '../../../../i18n';
import { Button } from '../../../../ui/Button';
import { Chevron } from '../../../../ui/Chevron';
import { Icon } from '../../../../ui/Icon';
import { IconButton } from '../../../../ui/IconButton';
import { Input } from '../../../../ui/Input';
import { ListRow } from '../../../../ui/ListRow';
import { PlainButton } from '../../../../ui/PlainButton';
import { SectionHeader } from '../../../../ui/SectionHeader';
import { Select } from '../../../../ui/Select';
import { SettingsSection } from '../parts';
import {
  countsOfGroup,
  PERMISSION_RULE_GROUPS,
  type PermissionRuleGroup,
  type PermissionRuleKind,
  type PermissionRuleRow,
} from './customPermissionRules';
import type { CustomPermissionDraft } from './useCustomPermissionDraft';

const KIND_LABEL: Record<PermissionRuleKind, TranslationKey> = {
  readableRoots: 'settings.customPermissionReadableRoots',
  writableRoots: 'settings.customPermissionWritableRoots',
  allowedCommandPrefixes: 'settings.customPermissionAllowedPrefixes',
  deniedCommandPrefixes: 'settings.customPermissionDeniedPrefixes',
};

const GROUP_LABEL: Record<PermissionRuleGroup, TranslationKey> = {
  files: 'settings.permissionRules.files',
  commands: 'settings.permissionRules.commands',
};

const PLACEHOLDER: Record<PermissionRuleGroup, TranslationKey> = {
  files: 'settings.permissionRules.pathPlaceholder',
  commands: 'settings.permissionRules.prefixPlaceholder',
};

const GROUPS: readonly PermissionRuleGroup[] = ['files', 'commands'];

/**
 * The policy page's entry to the custom rules: one row per rule group with its saved counts; the rules themselves
 * are edited on the group's own page.
 */
export const CustomPermissionSummary: React.FC<{
  draft: CustomPermissionDraft;
  onOpen: (group: PermissionRuleGroup) => void;
  /** The group whose page was just closed: its row takes focus back. */
  returnFocus?: PermissionRuleGroup | null;
}> = ({ draft, onOpen, returnFocus }) => {
  const { t } = useI18n();
  const rowRefs = useRef<Partial<Record<PermissionRuleGroup, HTMLButtonElement | null>>>({});
  useEffect(() => {
    if (returnFocus) rowRefs.current[returnFocus]?.focus();
  }, [returnFocus]);
  const summary = (group: PermissionRuleGroup) => {
    const [first, second] = countsOfGroup(draft.saved, group);
    if (first + second === 0) return t('settings.permissionRules.none');
    return group === 'files'
      ? t('settings.permissionRules.filesSummary', { read: first, write: second })
      : t('settings.permissionRules.commandsSummary', { allow: first, deny: second });
  };
  return (
    <SettingsSection
      variant="rows"
      className="settings-permission-rules"
      title={t('settings.customPermissionTitle')}
      description={t('settings.customPermissionHint')}
      data-testid="settings-custom-permissions"
    >
      {GROUPS.map((group) => (
        <ListRow
          key={group}
          ref={(element) => {
            rowRefs.current[group] = element;
          }}
          className="settings-permission-group-row"
          data-testid={`settings-permission-open-${group}`}
          description={summary(group)}
          trailing={
            <>
              {draft.dirty && draft.dirtyGroups.includes(group) ? (
                <span className="settings-editor-dirty">{t('settings.unsaved')}</span>
              ) : null}
              <Chevron />
            </>
          }
          onClick={() => onOpen(group)}
        >
          {t(GROUP_LABEL[group])}
        </ListRow>
      ))}
    </SettingsSection>
  );
};

const RuleRow: React.FC<{
  row: PermissionRuleRow;
  group: PermissionRuleGroup;
  draft: CustomPermissionDraft;
}> = ({ row, group, draft }) => {
  const { t } = useI18n();
  const busy = draft.status === 'saving';
  return (
    <div className="settings-permission-rule" role="listitem" data-testid="settings-permission-rule">
      <Select
        className="settings-permission-rule-kind"
        value={row.kind}
        options={PERMISSION_RULE_GROUPS[group].map((kind) => ({ value: kind, label: t(KIND_LABEL[kind]) }))}
        onChange={(kind) => draft.updateRow(row.id, { kind: kind as PermissionRuleKind })}
        disabled={busy}
        dataTestId={`settings-permission-rule-kind-${row.id}`}
        ariaLabel={t('settings.permissionRules.kind')}
      />
      <Input
        id={`settings-permission-rule-${row.id}`}
        className="settings-permission-rule-value"
        value={row.value}
        placeholder={t(PLACEHOLDER[group])}
        aria-label={t(KIND_LABEL[row.kind])}
        disabled={busy}
        spellCheck={false}
        onChange={(event) => draft.updateRow(row.id, { value: event.currentTarget.value })}
      />
      <IconButton label={t('settings.permissionRules.remove')} disabled={busy} onClick={() => draft.removeRow(row.id)}>
        <Icon name="trash" size={16} />
      </IconButton>
    </div>
  );
};

/** One rule group's page: back to Policy, the group's rules one per row, add, and one save for all groups. */
export const CustomPermissionPage: React.FC<{
  group: PermissionRuleGroup;
  draft: CustomPermissionDraft;
  onBack: () => void;
}> = ({ group, draft, onBack }) => {
  const { t } = useI18n();
  const kinds: readonly PermissionRuleKind[] = PERMISSION_RULE_GROUPS[group];
  const rows = draft.rows.filter((row) => kinds.includes(row.kind));
  const titleRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<number | null>(null);
  useEffect(() => titleRef.current?.focus(), []);
  useEffect(() => {
    if (pendingFocus.current === null) return;
    document.getElementById(`settings-permission-rule-${pendingFocus.current}`)?.focus();
    pendingFocus.current = null;
  }, [draft.rows]);
  const statusText =
    draft.status === 'saving'
      ? t('settings.customPermissionSaving')
      : draft.status === 'saved'
        ? t('settings.customPermissionSaved')
        : draft.status === 'error'
          ? t('settings.customPermissionError')
          : draft.dirty
            ? t('settings.unsaved')
            : '';
  return (
    <div className="settings-permission-page" data-testid={`settings-permission-page-${group}`}>
      <PlainButton className="settings-subpage-back" onClick={onBack}>
        <Chevron direction="left" />
        <span>{t('settings.permissionRules.back')}</span>
      </PlainButton>
      <div ref={titleRef} tabIndex={-1} className="settings-subpage-title">
        <SectionHeader title={t(GROUP_LABEL[group])} description={t('settings.customPermissionHint')} />
      </div>
      <div className="settings-permission-rule-list" role="list" aria-label={t(GROUP_LABEL[group])}>
        {rows.length > 0 ? (
          rows.map((row) => <RuleRow key={row.id} row={row} group={group} draft={draft} />)
        ) : (
          <p className="settings-permission-rule-empty">{t('settings.permissionRules.empty')}</p>
        )}
      </div>
      <div className="settings-permission-page-actions">
        <Button
          variant="ghost"
          disabled={draft.status === 'saving'}
          data-testid="settings-permission-rule-add"
          onClick={() => {
            pendingFocus.current = draft.addRow(PERMISSION_RULE_GROUPS[group][0]);
          }}
        >
          <Icon name="plus" size={14} />
          {t('settings.permissionRules.add')}
        </Button>
        <span className="settings-save-status" role="status" data-status={draft.dirty ? 'dirty' : draft.status}>
          {statusText}
        </span>
        <Button
          variant="primary"
          disabled={!draft.dirty || draft.status === 'saving'}
          data-testid="settings-permission-rule-save"
          onClick={draft.save}
        >
          {t('settings.customPermissionSave')}
        </Button>
      </div>
    </div>
  );
};
