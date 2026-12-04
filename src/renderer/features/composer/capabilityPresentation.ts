import type { TranslationKey } from '../../i18n';
import type { CapabilityResolutionState, CapabilityUnavailableReason } from '../../lib/capabilityResolution';

export interface CapabilityStatusPresentation {
  labelKey?: TranslationKey;
  detailKey?: TranslationKey;
  refreshing: boolean;
}

/** Why the catalog rules the committed model out, in words; the diagnostic message only travels through「复制详情」. */
const UNAVAILABLE_DETAIL_KEYS: Record<CapabilityUnavailableReason, TranslationKey> = {
  'provider-unavailable': 'composer.effort.capabilityUnavailableProvider',
  'model-disabled': 'composer.effort.capabilityUnavailableDisabled',
  'tools-unsupported': 'composer.effort.capabilityUnavailableTools',
  'model-unavailable': 'composer.effort.capabilityUnavailableModel',
};

export function capabilityStatusPresentation(state: CapabilityResolutionState): CapabilityStatusPresentation {
  switch (state.status) {
    case 'loading':
      return { labelKey: 'composer.effort.capabilityLoading', refreshing: false };
    case 'unconfigured':
      return { labelKey: 'composer.effort.capabilityUnconfigured', refreshing: false };
    // Not a verdict: the copy has not proven the model, and sending asks main, which confirms it.
    case 'unconfirmed':
      return { labelKey: 'composer.effort.unverified', refreshing: false };
    case 'unavailable':
      return {
        labelKey: 'composer.effort.capabilityUnavailable',
        detailKey: UNAVAILABLE_DETAIL_KEYS[state.reason],
        refreshing: false,
      };
    case 'error':
      return {
        labelKey: 'composer.effort.capabilityError',
        detailKey: 'composer.effort.capabilityErrorDetail',
        refreshing: false,
      };
    case 'refreshing':
      return { refreshing: true };
    case 'ready':
      return { refreshing: false };
    default:
      return { refreshing: false };
  }
}
