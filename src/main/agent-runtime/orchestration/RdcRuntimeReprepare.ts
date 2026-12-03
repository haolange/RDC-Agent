import { AppError } from '@shared/errors/appError';
import {
  bindRdcTurn,
  freezeRdcTurnBinding,
  rdcBindingFingerprint,
  type RdcTurnBinding,
} from '../../rdc/RdcTurnBindings';
import { operationFingerprint } from '../../rdc/RdcOperationCatalog';
import { rebuildEffectiveRuntimePlan, type EffectiveRuntimePlan } from '../EffectiveRuntimePlan';
import type { RdcContextLease } from '../../rdc/RdcRuntimeContextRegistry';

/**
 * Compile the next RDC identity from frozen authority; installation is a separate host transaction.
 * The PromptPlan carries no replay identity, so it stays frozen and the model reads identity from
 * runtime_context; only the binding and the plan fingerprint move to the new epoch.
 */
export function prepareRdcRuntimeEpoch(input: {
  sessionId: string;
  projectId: string;
  previousPlan: EffectiveRuntimePlan;
  previousBinding: RdcTurnBinding;
  lease: RdcContextLease | null;
  catalog: readonly Record<string, unknown>[];
}): { plan: EffectiveRuntimePlan; binding: RdcTurnBinding } {
  const { previousPlan, previousBinding, lease } = input;
  const previousBindingFingerprint = rdcBindingFingerprint(previousBinding);
  if (
    previousPlan.projectId !== input.projectId ||
    previousPlan.rdcBindingFingerprint !== previousBindingFingerprint ||
    rebuildEffectiveRuntimePlan(previousPlan, { rdcBindingFingerprint: previousBindingFingerprint }).fingerprint !==
      previousPlan.fingerprint
  ) {
    throw new AppError('RDC_REPREPARE_FROZEN_PLAN_CHANGED', 'the prior plan and binding no longer agree.');
  }
  if (
    lease &&
    (lease.ownerSessionId !== input.sessionId ||
      lease.ownerProjectId !== input.projectId ||
      lease.delegatedFrom ||
      lease.quarantineReason ||
      !lease.runtimeContext.captureFileId ||
      !lease.runtimeContext.replaySessionId)
  ) {
    throw new AppError('RDC_REPREPARE_OWNER_INVALID', 'a complete owning replay is required.');
  }
  if (previousBinding.identity && operationFingerprint(input.catalog) !== previousBinding.definitionsFingerprint) {
    throw new AppError('RDC_REPREPARE_CATALOG_CHANGED', 'the native operation contract differs from the frozen turn.');
  }
  const binding = freezeRdcTurnBinding(previousBinding.cli, input.catalog, lease);
  const bindingFingerprint = rdcBindingFingerprint(binding);
  if (bindingFingerprint === previousBindingFingerprint) {
    throw new AppError('RDC_REPREPARE_IDENTITY_UNCHANGED', 'a runtime epoch requires a new RDC identity.');
  }
  const plan = rebuildEffectiveRuntimePlan(previousPlan, { rdcBindingFingerprint: bindingFingerprint });
  bindRdcTurn(plan, binding);
  return { plan, binding };
}
