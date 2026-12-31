import { useState, type Dispatch, type SetStateAction } from 'react';
import { GPU_NO_PROGRESS_TIMEOUT_RANGE_MS } from '@shared/constants/appSettingsDefaults';
import { Button } from '../../../../ui/Button';
import { Details } from '../../../../ui/Details';
import { Icon } from '../../../../ui/Icon';
import { InlineError } from '../../../../ui/InlineError';
import { Input } from '../../../../ui/Input';
import { Switch } from '../../../../ui/Switch';
import { Textarea } from '../../../../ui/Textarea';
import { SettingsField } from '../parts';
import { useI18n } from '../../../../i18n';
import { envToText, textToEnv } from './toolEnvText';
import type { useGpuInstallation } from './useGpuInstallation';
import type { GpuCliInvokerSettings } from '@shared/types/settings';

interface Props {
  installation: ReturnType<typeof useGpuInstallation>;
  gpuCliDraft: GpuCliInvokerSettings;
  onGpuCliDraftChange: Dispatch<SetStateAction<GpuCliInvokerSettings>>;
}

export function GpuCliInvokerSettingsFields({ gpuCliDraft: draft, onGpuCliDraftChange: change, installation }: Props) {
  const { t } = useI18n();
  const [envText, setEnvText] = useState(() => envToText(draft.env));
  const patch = (value: Partial<GpuCliInvokerSettings>) => {
    installation.invalidate();
    change({ ...draft, ...value });
  };
  return (
    <section className="settings-local-tool-form settings-renderdoc-toolchain" data-testid="settings-gpu-toolchain">
      <SettingsField
        label={t('settings.gpuFolder')}
        htmlFor="settings-gpu-installation-root"
        description={t('settings.gpuFolderHint')}
      >
        <div className="settings-gpu-location">
          <Input
            id="settings-gpu-installation-root"
            readOnly
            value={installation.root || draft.command}
            data-tooltip={installation.root || draft.command}
            placeholder={t('settings.gpuNotSelected')}
          />
          <Button size="sm" disabled={installation.busy} onClick={() => void installation.select()}>
            {t('settings.gpuSelect')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            loading={installation.operation === 'detect'}
            disabled={installation.busy}
            onClick={() => void installation.detect()}
          >
            {t('settings.gpuDetect')}
          </Button>
        </div>
      </SettingsField>
      {installation.candidates.length > 0 ? (
        <div className="settings-gpu-candidates">
          {installation.candidates.map((candidate) => (
            <Button
              key={candidate.root}
              size="sm"
              variant="ghost"
              disabled={installation.busy || !!candidate.problem}
              data-tooltip={candidate.problem || candidate.root}
              onClick={() => void installation.choose(candidate.root)}
            >
              {candidate.root}
            </Button>
          ))}
        </div>
      ) : null}
      <div className="settings-gpu-apply">
        <Button
          size="sm"
          variant="primary"
          loading={installation.operation === 'apply'}
          disabled={installation.busy || !installation.root}
          onClick={() => void installation.apply()}
        >
          {t(installation.operation === 'apply' ? 'settings.gpuVerifying' : 'settings.gpuApply')}
        </Button>
        {installation.error ? (
          <InlineError detail={installation.error}>{t('settings.gpuApplyFailed')}</InlineError>
        ) : installation.summary ? (
          <p className="settings-gpu-status" role="status">
            <Icon name="check" size={14} />
            {t('settings.gpuAppliedSummary', {
              version: installation.summary.runtime.version ?? '',
              count: installation.summary.runtime.catalog.toolCount ?? 0,
            })}
          </p>
        ) : installation.detected && !installation.candidates.length ? (
          <p className="settings-gpu-status" role="status">
            {t('settings.gpuNotFound')}
          </p>
        ) : null}
        {installation.summary && !installation.summary.captureReplay ? (
          <p className="settings-gpu-status" role="note">
            {t('settings.gpuNoCaptureReplay')}
          </p>
        ) : null}
      </div>
      <Details className="settings-gpu-advanced" summary={t('settings.gpuAdvanced')}>
        <div className="settings-local-tool-grid">
          <SettingsField layout="row" label={t('settings.gpuCliEnabled')} htmlFor="settings-gpu-enabled">
            <Switch
              checked={draft.enabled}
              disabled={installation.busy}
              onCheckedChange={(enabled) => patch({ enabled })}
              id="settings-gpu-enabled"
              data-testid="settings-gpu-enabled"
            />
          </SettingsField>
          <SettingsField
            label={t('settings.gpuNoProgressTimeout')}
            htmlFor="settings-gpu-no-progress-timeout"
            description={t('settings.gpuNoProgressTimeoutHint')}
            layout="row"
          >
            {/* Stored in milliseconds, edited in seconds within the range GPU Tool accepts. */}
            <Input
              id="settings-gpu-no-progress-timeout"
              type="number"
              min={GPU_NO_PROGRESS_TIMEOUT_RANGE_MS.min / 1000}
              max={GPU_NO_PROGRESS_TIMEOUT_RANGE_MS.max / 1000}
              step={1}
              disabled={installation.busy}
              value={draft.noProgressTimeoutMs / 1000}
              onChange={(event) => patch({ noProgressTimeoutMs: Math.round(Number(event.currentTarget.value) * 1000) })}
            />
          </SettingsField>
          <SettingsField
            label={t('settings.gpuCliEnv')}
            htmlFor="settings-gpu-environment"
            description={t('settings.gpuCliEnvHint')}
          >
            <Textarea
              id="settings-gpu-environment"
              disabled={installation.busy}
              value={envText}
              placeholder="NAME=value"
              spellCheck={false}
              onChange={(event) => {
                setEnvText(event.currentTarget.value);
                patch({ env: textToEnv(event.currentTarget.value) });
              }}
            />
          </SettingsField>
        </div>
      </Details>
    </section>
  );
}
