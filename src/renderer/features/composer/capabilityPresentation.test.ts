import { expect, it } from 'vitest';
import { translate } from '../../i18n/messages';
import { capabilityStatusPresentation } from './capabilityPresentation';

it('words every unavailable reason through a translation, never the diagnostic message', () => {
  const message = 'MODEL_TOOLS_UNSUPPORTED: provider/model toolCalling.state is unsupported.';
  const details = (['provider-unavailable', 'model-disabled', 'tools-unsupported', 'model-unavailable'] as const).map(
    (reason) => {
      const { labelKey, detailKey } = capabilityStatusPresentation({ status: 'unavailable', reason, message });
      expect(labelKey).toBe('composer.effort.capabilityUnavailable');
      return translate('zh-CN', detailKey!);
    },
  );
  expect(new Set(details).size).toBe(4);
  expect(details.join('\n')).not.toContain(message);
});

it('words an unconfirmed model neutrally, with no detail line or retry', () => {
  expect(capabilityStatusPresentation({ status: 'unconfirmed' })).toEqual({
    labelKey: 'composer.effort.unverified',
    refreshing: false,
  });
});
