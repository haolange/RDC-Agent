import React, { useState } from 'react';
import { Reveal } from '../../../../ui/Reveal';
import { Checkbox } from '../../../../ui/Checkbox';
import { Icon } from '../../../../ui/Icon';
import { Chevron } from '../../../../ui/Chevron';
import { IconButton } from '../../../../ui/IconButton';
import { Input } from '../../../../ui/Input';
import { Select } from '../../../../ui/Select';
import { Textarea } from '../../../../ui/Textarea';
import { SettingsField } from '../parts';
import { useI18n } from '../../../../i18n';
import { PlainButton } from '../../../../ui/PlainButton';
import { AgentSkillPicker, type AgentSkillCatalog } from './AgentSkillPicker';
import {
  AGENT_HANDOFF_ISSUE_KEYS,
  IMMEDIATE_HANDOFF_ISSUE_CODES,
  persistAgentHandoff,
  type AgentHandoffIssue,
} from './agentHandoffValidation';
import type { TranslationKey } from '../../../../i18n';
import type { AgentHandoffDefinition, AgentManifestDefinition } from '@shared/types/agentManifest';

type Field = AgentHandoffIssue['field'];

interface AgentHandoffCardProps {
  skills: AgentSkillCatalog;
  index: number;
  handoff: AgentHandoffDefinition;
  issues: AgentHandoffIssue[];
  targets: AgentManifestDefinition[];
  forceShowRequired: boolean;
  isFirst: boolean;
  isLast: boolean;
  expanded: boolean;
  onToggle: () => void;
  onChange: (handoff: AgentHandoffDefinition) => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onDelete: () => void;
  labelRef: (node: HTMLInputElement | null) => void;
  deleteRef: (node: HTMLButtonElement | null) => void;
}

/** One handoff rule: a collapsible numbered card; only one card is expanded at a time. */
export const AgentHandoffCard: React.FC<AgentHandoffCardProps> = ({
  skills,
  index,
  handoff,
  issues,
  targets,
  forceShowRequired,
  isFirst,
  isLast,
  expanded,
  onToggle,
  onChange,
  onMoveUp,
  onMoveDown,
  onDelete,
  labelRef,
  deleteRef,
}) => {
  const { t } = useI18n();
  const [touched, setTouched] = useState<Record<Field, boolean>>({
    label: false,
    labelTranslations: false,
    agent: false,
    prompt: false,
    promptTranslations: false,
  });
  const visible = (field: Field) =>
    issues.filter(
      (issue) =>
        issue.field === field && (forceShowRequired || IMMEDIATE_HANDOFF_ISSUE_CODES.has(issue.code) || touched[field]),
    );
  const patch = (partial: Partial<AgentHandoffDefinition>) => onChange(persistAgentHandoff({ ...handoff, ...partial }));
  const staleTarget = Boolean(handoff.agent) && !targets.some((agent) => agent.id === handoff.agent);
  const shown = issues.some((issue) => visible(issue.field).includes(issue));
  const errorId = (field: Field) => `settings-handoff-error-${field}-${index}`;
  const errorText = (issue: AgentHandoffIssue) =>
    t(
      AGENT_HANDOFF_ISSUE_KEYS[issue.code] as TranslationKey,
      issue.code === 'target-unknown' || issue.code === 'target-disabled' ? { id: handoff.agent } : undefined,
    );
  const renderErrors = (field: Field) =>
    visible(field).map((issue) => (
      <small key={issue.code} id={errorId(field)} className="settings-handoff-error" role="alert">
        {errorText(issue)}
      </small>
    ));
  const targetName = targets.find((agent) => agent.id === handoff.agent)?.name || handoff.agent;
  const bodyId = `settings-handoff-body-${index}`;

  return (
    <article
      className={`settings-handoff-card${expanded ? ' is-expanded' : ''}`}
      data-testid={`settings-agent-handoff-card-${index}`}
      data-invalid={shown ? 'true' : undefined}
    >
      <div className="settings-handoff-card-head">
        <PlainButton
          className="settings-handoff-card-toggle"
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={onToggle}
        >
          <span className="settings-handoff-card-index">{index + 1}</span>
          <Chevron open={expanded} />
          <strong className="settings-handoff-card-title">
            {handoff.label.trim() || t('settings.agentHandoffUntitled')}
          </strong>
          {!expanded && targetName ? <small className="settings-handoff-card-target">→ {targetName}</small> : null}
          {shown ? <Icon name="warning" size={14} className="settings-handoff-card-warning" /> : null}
        </PlainButton>
        <div className="settings-handoff-card-actions">
          <IconButton label={t('settings.agentHandoffMoveUp')} size="sm" disabled={isFirst} onClick={onMoveUp}>
            <Icon name="arrow-up" size={14} />
          </IconButton>
          <IconButton label={t('settings.agentHandoffMoveDown')} size="sm" disabled={isLast} onClick={onMoveDown}>
            <Icon name="arrow-down" size={14} />
          </IconButton>
          <IconButton
            label={t('settings.delete')}
            size="sm"
            className="settings-handoff-delete"
            ref={deleteRef}
            onClick={onDelete}
          >
            <Icon name="trash" size={14} />
          </IconButton>
        </div>
      </div>

      <Reveal open={expanded}>
        {(shownBody) => (
          <div id={bodyId} className="settings-handoff-card-body" hidden={!shownBody}>
            <SettingsField
              label={t('settings.agentHandoffLabel')}
              htmlFor={`settings-handoff-label-${index}`}
              layout="row"
            >
              <Input
                id={`settings-handoff-label-${index}`}
                ref={labelRef}
                value={handoff.label}
                placeholder={t('settings.agentHandoffLabelPlaceholder')}
                aria-invalid={visible('label').length > 0}
                aria-describedby={visible('label').length > 0 ? errorId('label') : undefined}
                onBlur={() => setTouched((current) => ({ ...current, label: true }))}
                onChange={(event) => patch({ label: event.currentTarget.value })}
              />
              {renderErrors('label')}
            </SettingsField>

            {(['zh-CN', 'en'] as const).map((language) => (
              <SettingsField
                key={language}
                label={t(
                  language === 'zh-CN' ? 'settings.agentHandoffLabelChinese' : 'settings.agentHandoffLabelEnglish',
                )}
                htmlFor={`settings-handoff-label-${language}-${index}`}
                layout="row"
              >
                <Input
                  id={`settings-handoff-label-${language}-${index}`}
                  value={handoff.labelTranslations?.[language] ?? ''}
                  placeholder={t('settings.agentHandoffLabelTranslationPlaceholder')}
                  maxLength={200}
                  aria-invalid={visible('labelTranslations').length > 0}
                  aria-describedby={visible('labelTranslations').length > 0 ? errorId('labelTranslations') : undefined}
                  onChange={(event) => {
                    const translations = { ...handoff.labelTranslations };
                    const value = event.currentTarget.value;
                    if (value.trim()) translations[language] = value;
                    else delete translations[language];
                    patch({ labelTranslations: Object.keys(translations).length ? translations : undefined });
                  }}
                />
              </SettingsField>
            ))}
            {renderErrors('labelTranslations')}

            <SettingsField label={t('settings.agentHandoffTarget')} layout="row">
              <Select
                dataTestId={`settings-agent-handoff-target-${index}`}
                ariaLabel={t('settings.agentHandoffTarget')}
                value={handoff.agent}
                placeholder={t('settings.agentHandoffTargetPlaceholder')}
                onChange={(value) => {
                  setTouched((current) => ({ ...current, agent: true }));
                  patch({ agent: value });
                }}
                options={[
                  ...(staleTarget
                    ? [{ value: handoff.agent, label: `${handoff.agent} ${t('settings.resourceEnumUnsupported')}` }]
                    : []),
                  ...targets.map((agent) => ({ value: agent.id, label: agent.name })),
                ]}
              />
              {renderErrors('agent')}
            </SettingsField>

            <SettingsField label={t('settings.agentHandoffPrompt')} layout="row" className="settings-handoff-prompt">
              <Textarea
                sizing="content"
                value={handoff.prompt}
                placeholder={t('settings.agentHandoffPromptPlaceholder')}
                aria-invalid={visible('prompt').length > 0}
                aria-describedby={visible('prompt').length > 0 ? errorId('prompt') : undefined}
                onBlur={() => setTouched((current) => ({ ...current, prompt: true }))}
                onChange={(event) => patch({ prompt: event.currentTarget.value })}
              />
              {renderErrors('prompt')}
            </SettingsField>

            {(['zh-CN', 'en'] as const).map((language) => (
              <SettingsField
                key={language}
                label={t(
                  language === 'zh-CN' ? 'settings.agentHandoffPromptChinese' : 'settings.agentHandoffPromptEnglish',
                )}
                htmlFor={`settings-handoff-prompt-${language}-${index}`}
                layout="row"
                className="settings-handoff-prompt"
              >
                <Textarea
                  id={`settings-handoff-prompt-${language}-${index}`}
                  sizing="content"
                  value={handoff.promptTranslations?.[language] ?? ''}
                  placeholder={t('settings.agentHandoffPromptTranslationPlaceholder')}
                  maxLength={4000}
                  aria-invalid={visible('promptTranslations').length > 0}
                  aria-describedby={
                    visible('promptTranslations').length > 0 ? errorId('promptTranslations') : undefined
                  }
                  onChange={(event) => {
                    const translations = { ...handoff.promptTranslations };
                    const value = event.currentTarget.value;
                    if (value.trim()) translations[language] = value;
                    else delete translations[language];
                    patch({ promptTranslations: Object.keys(translations).length ? translations : undefined });
                  }}
                />
              </SettingsField>
            ))}
            {renderErrors('promptTranslations')}

            <SettingsField label={t('settings.agentHandoffSend')} layout="row">
              <Checkbox
                checked={handoff.send === true}
                onCheckedChange={(checked) => patch({ send: checked || undefined })}
                label={t('settings.agentHandoffSendHelp')}
              />
            </SettingsField>
            <SettingsField label={t('settings.agentHandoffSurface')} layout="row">
              <Select
                dataTestId="settings-agent-handoff-surface"
                ariaLabel={t('settings.agentHandoffSurface')}
                value={handoff.surface ?? 'turn-end'}
                onChange={(surface) =>
                  patch({ surface: surface === 'turn-end' ? undefined : (surface as 'plan-gate' | 'hidden') })
                }
                options={[
                  { value: 'turn-end', label: t('settings.agentHandoffSurfaceTurnEnd') },
                  { value: 'plan-gate', label: t('settings.agentHandoffSurfacePlanGate') },
                  { value: 'hidden', label: t('settings.agentHandoffSurfaceHidden') },
                ]}
              />
            </SettingsField>
            <SettingsField label={t('settings.agentHandoffRequiredTools')} layout="stack">
              <Textarea
                sizing="content"
                value={(handoff.requiredToolIds ?? []).join('\n')}
                placeholder={t('settings.agentHandoffRequiredToolsHelp')}
                onChange={(event) => {
                  const requiredToolIds = event.currentTarget.value
                    .split(/\r?\n/)
                    .map((id) => id.trim())
                    .filter(Boolean);
                  patch({ requiredToolIds: requiredToolIds.length > 0 ? requiredToolIds : undefined });
                }}
              />
            </SettingsField>
            <SettingsField label={t('settings.agentHandoffRequiredSkills')} layout="stack">
              <AgentSkillPicker
                skills={skills}
                targetAgentId={handoff.agent}
                value={handoff.requiredSkillIds ?? []}
                onChange={(requiredSkillIds) => patch({ requiredSkillIds })}
              />
            </SettingsField>
          </div>
        )}
      </Reveal>
    </article>
  );
};
