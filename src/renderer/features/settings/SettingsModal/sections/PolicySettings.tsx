import React from 'react';
import {
  CONTEXT_COMPACTION_PERCENT_MAX,
  CONTEXT_COMPACTION_PERCENT_MIN,
  CONTEXT_COMPACTION_PERCENT_STEP,
} from '@shared/types/modelCapability';
import { DELIVERABLE_POLICIES } from '@shared/types/renderdocInvestigation';
import { deliverablePolicy } from '@shared/utils/deliverablePolicy';
import { useI18n } from '../../../../i18n';
import { useAppSettingsStore } from '../../../../stores/appSettingsStore';
import { Select } from '../../../../ui/Select';
import { Tabs } from '../../../../ui/Tabs';
import { SettingsField, SettingsSection } from '../parts';
import { CustomPermissionFields } from './CustomPermissionFields';
import { RuntimeScopePanel } from './RuntimeScopePanel';
import type { RdcRuntimeOverview } from '@shared/types/rdcRuntime';

const COMPACTION_PERCENT_OPTIONS: number[] = (() => {
  const options: number[] = [];
  for (
    let percent = CONTEXT_COMPACTION_PERCENT_MIN;
    percent <= CONTEXT_COMPACTION_PERCENT_MAX;
    percent += CONTEXT_COMPACTION_PERCENT_STEP
  ) {
    options.push(percent);
  }
  return options;
})();

export const PolicySettings: React.FC<{
  overview: RdcRuntimeOverview | null;
  scope: 'user' | 'project';
  onScopeChange: (scope: 'user' | 'project') => void;
  onChanged: (overview: RdcRuntimeOverview) => void;
}> = ({ overview, scope, onScopeChange, onChanged }) => {
  const { t } = useI18n();
  const percent = useAppSettingsStore((state) => state.settings.agentRuntime.context.compactionThresholdPercent);
  const setCompactionThresholdPercent = useAppSettingsStore((state) => state.setCompactionThresholdPercent);
  const visualReportPolicy = useAppSettingsStore((state) =>
    deliverablePolicy(state.settings.agentRuntime, 'visual_report'),
  );
  const setDeliverablePolicy = useAppSettingsStore((state) => state.setDeliverablePolicy);

  return (
    <section className="settings-page settings-page-policy" data-settings-search="policy">
      <RuntimeScopePanel
        overview={overview}
        scope={scope}
        onScopeChange={onScopeChange}
        kinds={['policy']}
        onChanged={onChanged}
        editorPresentation="dialog"
        emptyDescriptionExtra={t('settings.policyEmptyBaseline')}
      />
      <SettingsSection
        variant="rows"
        title={t('settings.globalRuntimeSettings')}
        data-testid="settings-agent-runtime-block"
      >
        <SettingsField
          label={t('settings.compactionThreshold')}
          description={t('settings.compactionThresholdHint')}
          layout="row"
          className="settings-policy-threshold"
          search="compaction"
          testId="settings-compaction-threshold"
        >
          <Select
            dataTestId="settings-compaction-threshold"
            ariaLabel={t('settings.compactionThreshold')}
            value={String(percent)}
            onChange={(value) => {
              void setCompactionThresholdPercent(Number(value));
            }}
            options={COMPACTION_PERCENT_OPTIONS.map((option) => ({
              value: String(option),
              label: t('settings.compactionThresholdPercent', { percent: option }),
            }))}
          />
        </SettingsField>
        <SettingsField
          label={t('settings.visualReportDeliverable')}
          description={t(
            visualReportPolicy === 'required'
              ? 'settings.visualReportDeliverableRequiredHint'
              : 'settings.visualReportDeliverableAutoHint',
          )}
          layout="row"
          search="visual-report"
          testId="settings-visual-report-deliverable"
        >
          <Tabs
            variant="segmented"
            label={t('settings.visualReportDeliverable')}
            value={visualReportPolicy}
            tabs={DELIVERABLE_POLICIES.map((policy) => ({
              id: policy,
              label: t(`settings.deliverablePolicy.${policy}`),
            }))}
            onChange={(policy) => {
              if (policy === 'auto' || policy === 'required') void setDeliverablePolicy('visual_report', policy);
            }}
          />
        </SettingsField>
      </SettingsSection>
      <CustomPermissionFields />
    </section>
  );
};
