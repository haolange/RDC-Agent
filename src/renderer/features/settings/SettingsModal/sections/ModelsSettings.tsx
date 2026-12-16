import React from 'react';
import { useI18n } from '../../../../i18n';
import { SectionHeader } from '../../../../ui/SectionHeader';
import { AgentDefaultModelSection } from './AgentDefaultModelSection';
import { ProvidersSettings } from './ProvidersSettings';
import { useAgentModelOptions } from './useAgentModelOptions';
import { useDefaultModelControls } from './useDefaultModelControls';
import type { AppSettings, LlmProviderEntry, SettingsPatchOp } from '@shared/types/settings';
import type { ProviderCatalogCategory } from '../types';

interface ModelsSettingsProps {
  settings: AppSettings;
  accountProviders: LlmProviderEntry[];
  providerCatalog: LlmProviderEntry[];
  providerCatalogCategories: ProviderCatalogCategory[];
  getResolvedProviderLabel: (provider: Pick<LlmProviderEntry, 'label'>) => string;
  onDisconnectProvider: (provider: LlmProviderEntry) => void | Promise<void>;
  onOpenProviderConnection: (provider: LlmProviderEntry) => void;
  onAgentModelOps: (ops: SettingsPatchOp[]) => Promise<void>;
}

/**
 * The connected services, then which of their models do the default, auto-review and closing-review work (as on
 * Antigravity's models page), so the Agents page keeps its height for the Agents themselves.
 */
export const ModelsSettings: React.FC<ModelsSettingsProps> = ({ settings, onAgentModelOps, ...providers }) => {
  const { t } = useI18n();
  const models = useDefaultModelControls(onAgentModelOps);
  const modelOptions = useAgentModelOptions(settings);
  return (
    <section className="settings-page settings-page-models" data-settings-search="models">
      <div className="settings-models-page">
        <ProvidersSettings {...providers} />
      </div>
      <div className="settings-block settings-default-models">
        <SectionHeader title={t('settings.defaultModelsTitle')} description={t('settings.defaultModelsHint')} />
        <AgentDefaultModelSection settings={settings} modelOptions={modelOptions} models={models} />
      </div>
    </section>
  );
};
