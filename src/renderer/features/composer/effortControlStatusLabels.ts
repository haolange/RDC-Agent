import { isFastModeDenied, isMaxContextDenied } from '../../lib/turnControlsUtils';
import type { EffectiveModel } from '@shared/types/providerCapability';

type StatusLabelKey =
  | 'composer.effort.fixed'
  | 'composer.effort.unverified'
  | 'composer.effort.unsupported'
  | 'composer.effort.providerManaged'
  | 'composer.effort.currentAccountUnavailable';

function resolveControlStatusLabel(
  state: string | undefined,
  unverified: boolean,
  denied: boolean,
  t: (key: StatusLabelKey) => string,
): string | undefined {
  if (state === 'fixed') return t('composer.effort.fixed');
  if (state === 'unsupported') return t('composer.effort.unsupported');
  if (state === 'provider-managed') return t('composer.effort.providerManaged');
  if (state === 'blocked' || denied) return t('composer.effort.currentAccountUnavailable');
  if (state === 'unknown' || unverified) return t('composer.effort.unverified');
  return undefined;
}

export function buildEffortCapabilityStatusLabels(input: {
  capability: EffectiveModel | null;
  capabilityReady: boolean;
  capabilityStateLabel: string | undefined;
  maxTierUnverified: boolean;
  fastUnverified: boolean;
  t: (key: StatusLabelKey) => string;
}): {
  maxContextStatusLabel: string | undefined;
  fastModelStatusLabel: string | undefined;
} {
  const { capability, capabilityReady, capabilityStateLabel, t } = input;
  const maxContextCapability = capability?.resolvedControls?.maxContext ?? capability?.controls.maxContext ?? null;
  const fastCapability = capability?.resolvedControls?.fast ?? capability?.controls.fast ?? null;

  const maxContextStatusLabel = !capabilityReady
    ? capabilityStateLabel
    : resolveControlStatusLabel(
        maxContextCapability?.state,
        input.maxTierUnverified,
        isMaxContextDenied(capability),
        t,
      );

  const fastModelStatusLabel = !capabilityReady
    ? capabilityStateLabel
    : resolveControlStatusLabel(fastCapability?.state, input.fastUnverified, isFastModeDenied(capability), t);

  return { maxContextStatusLabel, fastModelStatusLabel };
}
