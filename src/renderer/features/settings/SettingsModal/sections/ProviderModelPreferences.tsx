import { getReasoningSelectionOrder, type ReasoningSelection } from '@shared/types/modelCapability';
import { Select } from '../../../../ui/Select';
import { Input } from '../../../../ui/Input';
import { SettingsField } from '../parts';
import { formatReasoningDefault, getReasoningLabelKey } from '../modelCapabilitySummaryUtils';
import { getProviderProtocolLabel } from '../utils';
import { useI18n } from '../../../../i18n';
import type { ProviderModelCapabilitySummaryProps } from './ProviderModelCapabilitySummary';

type Props = Pick<
  ProviderModelCapabilitySummaryProps,
  'model' | 'effectiveModel' | 'snapshot' | 'loading' | 'onModelChange'
>;

export function ProviderModelPreferences({ model, effectiveModel, snapshot, loading, onModelChange }: Props) {
  const { t } = useI18n();
  if (!effectiveModel) return null;
  const reasoning = effectiveModel.controls.reasoning;
  const reasoningUnverified = reasoning.kind === 'unknown';
  const reasoningDefaultUnverified =
    reasoningUnverified || reasoning.defaultState === 'unknown' || reasoning.defaultState === 'provider-managed';
  const reasoningOptions = reasoningUnverified ? [] : getReasoningSelectionOrder(reasoning);
  const routeOptions = effectiveModel.routeOptions ?? [];
  const effectiveRouteOption =
    routeOptions.find((option) => option.routeRevision === effectiveModel.routeRevision) ??
    routeOptions.find((option) => option.route.protocol === effectiveModel.route.protocol);
  const selectedRouteOptionId =
    model.preferredRouteOptionId ??
    effectiveModel.preferredRouteOptionId ??
    effectiveRouteOption?.id ??
    routeOptions[0]?.id ??
    '';

  const updateBudget = (raw: string) => {
    const parsed = Number(raw);
    onModelChange({
      defaultBudgetTokens: raw.trim() && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined,
    });
  };
  return (
    <section className="settings-model-preferences" data-testid={`settings-provider-model-preferences-${model.id}`}>
      <div className="settings-model-preferences-heading">
        <span className="settings-model-capability-section-label">
          {t('settings.providers.capability.preferences')}
        </span>
        <p className="settings-section-description">{t('settings.providers.capability.preferencesHint')}</p>
      </div>
      <div className="settings-model-preferences-grid">
        {routeOptions.length > 1 ? (
          <SettingsField
            label={t('settings.providers.capability.route')}
            description={t('settings.providers.capability.routeHint')}
          >
            <Select
              dataTestId={`settings-model-route-${model.id}`}
              ariaLabel={t('settings.providers.capability.route')}
              value={selectedRouteOptionId}
              disabled={loading || snapshot?.refreshing}
              onChange={(value) => onModelChange({ preferredRouteOptionId: value || undefined })}
              options={routeOptions.map((option) => ({
                value: option.id,
                label: option.label ?? getProviderProtocolLabel(option.route.protocol),
                disabled: option.availability !== 'available',
              }))}
            />
          </SettingsField>
        ) : null}
        <SettingsField label={t('settings.providers.capability.defaultReasoning')}>
          <Select
            dataTestId={`settings-model-reasoning-${model.id}`}
            ariaLabel={t('settings.providers.capability.defaultReasoning')}
            value={reasoningDefaultUnverified ? '' : (model.defaultReasoningSelection ?? '')}
            disabled={reasoningOptions.length <= 1}
            onChange={(value) =>
              onModelChange({ defaultReasoningSelection: value ? (value as ReasoningSelection) : undefined })
            }
            options={[
              { value: '', label: formatReasoningDefault(reasoning, t) },
              ...reasoningOptions.map((selection) => ({ value: selection, label: t(getReasoningLabelKey(selection)) })),
            ]}
          />
        </SettingsField>
        <SettingsField
          label={t('settings.providers.capability.clientBudget')}
          description={
            effectiveModel.defaultBudgetTokens > 0
              ? t('settings.providers.capability.clientBudgetHint', {
                  value: effectiveModel.defaultBudgetTokens,
                })
              : undefined
          }
        >
          <Input
            type="number"
            min={1}
            step={1000}
            aria-label={t('settings.providers.capability.clientBudget')}
            value={model.defaultBudgetTokens ?? ''}
            placeholder={
              effectiveModel.defaultBudgetTokens > 0 ? String(effectiveModel.defaultBudgetTokens) : undefined
            }
            onChange={(event) => updateBudget(event.target.value)}
          />
        </SettingsField>
      </div>
    </section>
  );
}
