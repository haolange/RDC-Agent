import { AppError } from '@shared/errors/appError';
import {
  bindGpuTurn,
  freezeGpuTurnBinding,
  gpuBindingFingerprint,
  type GpuTurnBinding,
} from '../../gpu-tool/GpuTurnBindings';
import { operationFingerprint } from '../../gpu-tool/GpuOperationCatalog';
import { rebuildEffectiveRuntimePlan, type EffectiveRuntimePlan } from '../EffectiveRuntimePlan';
import type { GpuContextLease } from '../../gpu-tool/GpuRuntimeContextRegistry';

/**
 * Compile the next GPU identity from frozen authority; installation is a separate host transaction.
 * The PromptPlan carries no replay identity, so it stays frozen and the model reads identity from
 * runtime_context; only the binding and the plan fingerprint move to the new epoch.
 */
export function prepareGpuRuntimeEpoch(input: {
  sessionId: string;
  projectId: string;
  previousPlan: EffectiveRuntimePlan;
  previousBinding: GpuTurnBinding;
  lease: GpuContextLease | null;
  catalog: readonly Record<string, unknown>[];
}): { plan: EffectiveRuntimePlan; binding: GpuTurnBinding } {
  const { previousPlan, previousBinding, lease } = input;
  const previousBindingFingerprint = gpuBindingFingerprint(previousBinding);
  if (
    previousPlan.projectId !== input.projectId ||
    previousPlan.gpuBindingFingerprint !== previousBindingFingerprint ||
    rebuildEffectiveRuntimePlan(previousPlan, { gpuBindingFingerprint: previousBindingFingerprint }).fingerprint !==
      previousPlan.fingerprint
  ) {
    throw new AppError('GPU_REPREPARE_FROZEN_PLAN_CHANGED', 'the prior plan and binding no longer agree.');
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
    throw new AppError('GPU_REPREPARE_OWNER_INVALID', 'a complete owning replay is required.');
  }
  if (previousBinding.identity && operationFingerprint(input.catalog) !== previousBinding.definitionsFingerprint) {
    throw new AppError('GPU_REPREPARE_CATALOG_CHANGED', 'the native operation contract differs from the frozen turn.');
  }
  const binding = freezeGpuTurnBinding(previousBinding.cli, input.catalog, lease);
  const bindingFingerprint = gpuBindingFingerprint(binding);
  if (bindingFingerprint === previousBindingFingerprint) {
    throw new AppError('GPU_REPREPARE_IDENTITY_UNCHANGED', 'a runtime epoch requires a new GPU identity.');
  }
  const plan = rebuildEffectiveRuntimePlan(previousPlan, { gpuBindingFingerprint: bindingFingerprint });
  bindGpuTurn(plan, binding);
  return { plan, binding };
}
