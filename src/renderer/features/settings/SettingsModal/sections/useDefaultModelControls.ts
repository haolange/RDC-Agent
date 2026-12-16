import { useState } from 'react';
import { errorDetail } from '../../../../lib/errorDetail';
import type { SettingsPatchOp } from '@shared/types/settings';
import type { AgentModelFieldChange } from './AgentModelBindingFields';

/** Where a failed default-route write is reported: the default, auto-review or closing-review row. */
export const DEFAULT_MODEL_TARGET = '';
export const REVIEW_MODEL_TARGET = ':auto-review';
export const CLOSING_REVIEW_MODEL_TARGET = ':closing-review';

/** One field of a route that is not an Agent's; clearing the field sends null. */
export const nullableField = (change: AgentModelFieldChange) =>
  change.field === 'model'
    ? { field: 'model' as const, value: change.value ?? null }
    : { field: 'reasoningLevel' as const, value: change.value ?? null };

/**
 * The three default model routes of the Models page (default, auto-review, closing review). Each control commits
 * only the field it changed, so edits made before an earlier save returns never overwrite each other.
 */
export function useDefaultModelControls(onAgentModelOps: (ops: SettingsPatchOp[]) => Promise<void>) {
  const [modelError, setModelError] = useState<{ target: string; message: string } | null>(null);

  const commit = (op: SettingsPatchOp, target: string) => {
    setModelError(null);
    void onAgentModelOps([op]).catch((error: unknown) => {
      setModelError({ target, message: errorDetail(error) });
    });
  };

  return {
    modelError,
    setDefaultField: (change: AgentModelFieldChange) =>
      commit({ op: 'agentModels.setDefault', ...nullableField(change) }, DEFAULT_MODEL_TARGET),
    setReviewField: (change: AgentModelFieldChange) =>
      commit({ op: 'agentModels.setReview', ...nullableField(change) }, REVIEW_MODEL_TARGET),
    setClosingReviewField: (change: AgentModelFieldChange) =>
      commit({ op: 'agentModels.setClosingReview', ...nullableField(change) }, CLOSING_REVIEW_MODEL_TARGET),
  };
}
