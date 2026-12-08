import { describe, expect, it } from 'vitest';
import { buildEffortCapabilityStatusLabels } from './effortControlStatusLabels';
import type { EffectiveModel } from '@shared/types/providerCapability';

const capability = {
  controls: {
    maxContext: { state: 'fixed', fixedValue: true },
    fast: { state: 'unsupported', fixedValue: false },
  },
} as EffectiveModel;

const t = (key: string) => key;

describe('buildEffortCapabilityStatusLabels', () => {
  it('describes fixed-on and unsupported-off controls without hiding either row', () => {
    expect(
      buildEffortCapabilityStatusLabels({
        capability,
        capabilityReady: true,
        capabilityStateLabel: undefined,
        maxTierUnverified: false,
        fastUnverified: false,
        t,
      }),
    ).toEqual({
      maxContextStatusLabel: 'composer.effort.fixed',
      fastModelStatusLabel: 'composer.effort.unsupported',
    });
  });

  it('keeps both rows in the same loading state before capability resolution', () => {
    expect(
      buildEffortCapabilityStatusLabels({
        capability: null,
        capabilityReady: false,
        capabilityStateLabel: 'Loading capability',
        maxTierUnverified: false,
        fastUnverified: false,
        t,
      }),
    ).toEqual({
      maxContextStatusLabel: 'Loading capability',
      fastModelStatusLabel: 'Loading capability',
    });
  });

  it('distinguishes blocked, provider-managed, and unknown states cleanly', () => {
    const blockedCapability = {
      controls: {
        maxContext: { state: 'provider-managed', fixedValue: false },
        fast: { state: 'unknown', defaultValue: false },
      },
      resolvedControls: {
        maxContext: { state: 'provider-managed', value: false, defaultValue: false, disabled: true },
        fast: { state: 'blocked', value: false, defaultValue: false, disabled: true },
      },
    } as EffectiveModel;

    expect(
      buildEffortCapabilityStatusLabels({
        capability: blockedCapability,
        capabilityReady: true,
        capabilityStateLabel: undefined,
        maxTierUnverified: false,
        fastUnverified: false,
        t,
      }),
    ).toEqual({
      maxContextStatusLabel: 'composer.effort.providerManaged',
      fastModelStatusLabel: 'composer.effort.currentAccountUnavailable',
    });
  });
});
