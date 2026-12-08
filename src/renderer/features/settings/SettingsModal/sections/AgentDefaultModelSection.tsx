import { useId } from 'react';
import { InlineError } from '../../../../ui/InlineError';
import { humanizeError } from '../../../../i18n/humanizeError';
import { useI18n } from '../../../../i18n';
import { AgentModelSelect, AgentReasoningSelect, type AgentModelControlProps } from './AgentModelBindingFields';
import {
  CLOSING_REVIEW_MODEL_TARGET,
  DEFAULT_MODEL_TARGET,
  REVIEW_MODEL_TARGET,
  type useAgentModelControls,
} from './useAgentModelControls';
import type { AppSettings } from '@shared/types/settings';
import type { AgentModelOption } from '@shared/types/agentManifest';

/**
 * The model routes above the Agent list: three horizontal compact route cards (default, auto-review, and closing
 * review) so the Agent list below keeps full vertical breathing room.
 */
export function AgentDefaultModelSection({
  settings,
  modelOptions,
  models,
}: {
  settings: AppSettings;
  modelOptions: AgentModelOption[];
  models: Pick<
    ReturnType<typeof useAgentModelControls>,
    'modelError' | 'setDefaultField' | 'setReviewField' | 'setClosingReviewField'
  >;
}) {
  const closingReview = settings.agentModels.closingReview ?? {};
  const { t } = useI18n();
  const errorFor = (target: string) => (models.modelError?.target === target ? models.modelError.message : null);
  return (
    <div className="settings-agent-defaults" data-testid="settings-agent-default-model">
      <AgentModelRouteRow
        title={t('settings.agentDefaultModelTitle')}
        description={t('settings.agentDefaultModelHint')}
        binding={settings.agentModels.default}
        options={modelOptions}
        onChange={models.setDefaultField}
        error={errorFor(DEFAULT_MODEL_TARGET)}
        testIdPrefix="settings-agent-default"
      />
      <AgentModelRouteRow
        title={t('settings.agentReviewModelTitle')}
        description={t('settings.agentReviewModelHint')}
        binding={settings.agentModels.review ?? {}}
        fallback={settings.agentModels.default}
        options={modelOptions}
        onChange={models.setReviewField}
        error={errorFor(REVIEW_MODEL_TARGET)}
        testIdPrefix="settings-agent-review"
      />
      <AgentModelRouteRow
        title={t('settings.agentClosingReviewModelTitle')}
        description={t('settings.agentClosingReviewModelHint')}
        warning={t('settings.agentClosingReviewModelCost')}
        binding={closingReview}
        followLabels={{
          model: t('settings.agentModelFollowExecution'),
          reasoning: closingReview.model
            ? t('settings.agentReasoningDefault')
            : t('settings.agentReasoningFollowExecution'),
        }}
        options={modelOptions}
        onChange={models.setClosingReviewField}
        error={errorFor(CLOSING_REVIEW_MODEL_TARGET)}
        testIdPrefix="settings-agent-closing-review"
      />
    </div>
  );
}

/** One compact route card: concise label with hint tooltip, matched-size model and reasoning selectors. */
function AgentModelRouteRow({
  title,
  description,
  warning,
  error,
  testIdPrefix,
  ...control
}: AgentModelControlProps & {
  title: string;
  description: string;
  warning?: string;
  error: string | null;
  testIdPrefix: string;
}) {
  const { t } = useI18n();
  const titleId = useId();
  return (
    <div className="settings-agent-defaults-row" role="group" aria-labelledby={titleId} title={description}>
      <div className="settings-agent-defaults-card-head">
        <span id={titleId} className="settings-field-label">
          {title}
        </span>
      </div>
      <div className="settings-agent-defaults-controls">
        <AgentModelSelect {...control} />
        <AgentReasoningSelect {...control} testId={`${testIdPrefix}-reasoning-level`} />
      </div>
      {warning ? (
        <p className="settings-field-warning" title={warning}>
          {warning}
        </p>
      ) : null}
      {error ? (
        <InlineError className="settings-agent-defaults-error" detail={error}>
          {humanizeError(error, t, 'settings.agentModelSaveFailed')}
        </InlineError>
      ) : null}
    </div>
  );
}
