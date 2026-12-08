import React from 'react';
import { EFFORT_LABEL_KEYS } from '../../lib/reasoningLabels';
import { useDynStyle } from '../../lib/useDynStyle';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Chevron } from '../../ui/Chevron';
import { Switch } from '../../ui/Switch';
import { useI18n } from '../../i18n';
import { PlainButton } from '../../ui/PlainButton';
import { ProviderMark } from '../../patterns/ProviderMark';
import { EffortModeIconButton, getStopPosition } from './effortControlParts';
import { EFFORT_THUMB_WIDTH_PX, thumbInsetPercent } from './effortSliderGeometry';
import { EffortMaxField } from './EffortMaxField';
import type { MaxVisualTimeline } from './maxVisual';
import type { ExitingMaxPhase } from './useMaxVisualController';
import type { ReasoningSelection } from '@shared/types/modelCapability';

const EffortSliderStop: React.FC<{
  level: ReasoningSelection;
  isCurrent: boolean;
  leftPercent: number;
}> = ({ level, isCurrent, leftPercent }) => {
  const dynStyle = useDynStyle({ left: `${leftPercent}%` });
  return (
    <div
      className={`composer-effort-slider-stop${isCurrent ? ' is-current' : ''}`}
      data-effort-level={level}
      {...dynStyle}
    />
  );
};

export const ComposerModelEffortPanel: React.FC<{
  popupRef: React.RefObject<HTMLDivElement>;
  popupShiftPx: number;
  trackRef: React.RefObject<HTMLDivElement>;
  modelLabel: string;
  providerId?: string;
  providerLabel?: string;
  onOpenModels: () => void;
  capabilityStateDetail?: string;
  canRetryCapability?: boolean;
  capabilityRefreshing: boolean;
  capabilityRetryLabel: string;
  onRetryCapability: () => void;
  hasAdjustableReasoning: boolean;
  /** The reasoning level the turn uses, already translated. */
  reasoningLabel: string;
  displayLevel: ReasoningSelection;
  displayLevels: ReasoningSelection[];
  displayIndex: number;
  isDragging: boolean;
  showMaxTrack: boolean;
  exitingMaxPhase: ExitingMaxPhase;
  maxTimeline: MaxVisualTimeline;
  thumbRatio: number;
  thumbPercent: number;
  tooltipLeftPercent: number;
  tooltipLabel: string;
  trackWidthPx: number;
  positionTransitionsReady: boolean;
  maxContextAvailable: boolean;
  maxContextStatusLabel?: string;
  fastModelAvailable: boolean;
  fastModelStatusLabel?: string;
  maxContextMode: boolean;
  fastModel: boolean;
  onTrackPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void;
  onTrackPointerMove: (event: React.PointerEvent<HTMLDivElement>) => void;
  onTrackPointerUp: (event: React.PointerEvent<HTMLDivElement>) => void;
  onTrackClick: (event: React.MouseEvent<HTMLDivElement>) => void;
  onThumbKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void;
  /** Commits one of `displayLevels`; used by the on/off switch. */
  onSelectLevel: (level: ReasoningSelection) => void;
  onToggleMaxContext: () => void;
  onToggleFastModel: () => void;
  onMaxTimelineComplete: (revision: number) => void;
}> = ({
  popupRef,
  popupShiftPx,
  trackRef,
  modelLabel,
  providerId,
  providerLabel,
  onOpenModels,
  capabilityStateDetail,
  canRetryCapability = false,
  capabilityRefreshing,
  capabilityRetryLabel,
  onRetryCapability,
  hasAdjustableReasoning,
  reasoningLabel: currentReasoningLabel,
  displayLevel,
  displayLevels,
  displayIndex,
  isDragging,
  showMaxTrack,
  exitingMaxPhase,
  maxTimeline,
  thumbRatio,
  thumbPercent,
  tooltipLeftPercent,
  tooltipLabel,
  trackWidthPx,
  positionTransitionsReady,
  maxContextAvailable,
  maxContextStatusLabel,
  fastModelAvailable,
  fastModelStatusLabel,
  maxContextMode,
  fastModel,
  onTrackPointerDown,
  onTrackPointerMove,
  onTrackPointerUp,
  onTrackClick,
  onThumbKeyDown,
  onSelectLevel,
  onToggleMaxContext,
  onToggleFastModel,
  onMaxTimelineComplete,
}) => {
  const { t } = useI18n();
  const popupDynStyle = useDynStyle({
    '--composer-effort-popup-shift-x': `${popupShiftPx}px`,
  });
  const thumbDynStyle = useDynStyle({ left: `${thumbPercent}%` });
  const tooltipDynStyle = useDynStyle({ left: `${tooltipLeftPercent}%` });
  // While the slider moves the header follows it; otherwise it shows the level the turn uses.
  const reasoningLabel = hasAdjustableReasoning ? t(EFFORT_LABEL_KEYS[displayLevel]) : currentReasoningLabel;
  // A model whose reasoning is only on or off gets a switch: a two-stop slider implies a range it does not have.
  const onLevel =
    hasAdjustableReasoning && displayLevels.length === 2 && displayLevels[0] === 'off' ? displayLevels[1] : null;

  return (
    <div
      ref={popupRef}
      className="composer-model-effort-popup"
      data-testid="composer-model-effort-popup"
      role="dialog"
      aria-label={t('composer.effort.popupTitle')}
      {...popupDynStyle}
    >
      <div className="composer-model-effort-panel-head">
        <EffortModeIconButton
          mode="fast"
          data-testid="composer-model-effort-fast-mode"
          label={t('composer.effort.fastModel')}
          statusLabel={fastModelStatusLabel}
          available={fastModelAvailable}
          active={fastModel}
          onToggle={onToggleFastModel}
        >
          <Icon name="lightning" size={16} />
        </EffortModeIconButton>
        <div className="composer-model-effort-identity">
          <span className="composer-model-effort-level">
            {t('composer.effort.reasoningValue', { level: reasoningLabel })}
          </span>
          <PlainButton
            className="composer-model-effort-model"
            data-testid="composer-model-effort-open-picker"
            aria-label={t('composer.model.openPicker')}
            data-tooltip={providerLabel ? `${providerLabel} · ${modelLabel}` : modelLabel}
            onClick={onOpenModels}
          >
            <span>{modelLabel}</span>
            <Chevron size={12} />
          </PlainButton>
          {providerLabel ? (
            <span className="composer-model-effort-provider">
              {providerId ? <ProviderMark id={providerId} size={12} /> : null}
              <span>{providerLabel}</span>
            </span>
          ) : null}
          {canRetryCapability ? (
            <>
              {capabilityStateDetail ? (
                <p className="composer-model-effort-note is-error">{capabilityStateDetail}</p>
              ) : null}
              <Button variant="ghost" size="sm" onClick={onRetryCapability}>
                {capabilityRetryLabel}
              </Button>
            </>
          ) : capabilityStateDetail ? (
            <p className="composer-model-effort-note">{capabilityStateDetail}</p>
          ) : null}
          {capabilityRefreshing ? (
            <span className="composer-model-effort-refreshing" role="status">
              {t('composer.effort.capabilityRefreshing')}
            </span>
          ) : null}
        </div>
        <EffortModeIconButton
          mode="max-context"
          data-testid="composer-model-effort-max-mode"
          label={t('composer.effort.maxContext')}
          statusLabel={maxContextStatusLabel}
          available={maxContextAvailable}
          active={maxContextMode}
          onToggle={onToggleMaxContext}
        >
          <Icon name="max-mode" size={16} />
        </EffortModeIconButton>
      </div>

      {onLevel ? (
        <div className="composer-effort-switch-row">
          <span className="composer-effort-switch-title">{t('composer.effort.thinkingSwitch')}</span>
          <Switch
            data-testid="composer-effort-switch"
            aria-label={t('composer.effort.thinkingSwitch')}
            data-tooltip={t('composer.effort.thinkingSwitchHint')}
            checked={displayLevel !== 'off'}
            onCheckedChange={(on) => onSelectLevel(on ? onLevel : 'off')}
          />
        </div>
      ) : hasAdjustableReasoning ? (
        <div className="composer-effort-slider-section">
          <div
            ref={trackRef}
            className={`composer-effort-slider is-level-${displayLevel}${isDragging ? ' is-dragging' : ''}${showMaxTrack ? ' is-max-visual' : ''}${exitingMaxPhase !== 'off' ? ` is-exiting-max is-exiting-max-${exitingMaxPhase}` : ''}${positionTransitionsReady ? '' : ' is-layout-stabilizing'} is-max-phase-${maxTimeline.phase}`}
            data-testid="composer-effort-slider"
            data-exiting-max={exitingMaxPhase}
            data-max-phase={maxTimeline.phase}
            data-max-progress="0.000"
            data-max-stops-opacity={maxTimeline.fromStopsOpacity.toFixed(3)}
            data-max-emitter-ratio={thumbRatio.toFixed(3)}
            data-max-field-energy={maxTimeline.fromEnergy.toFixed(3)}
            data-max-clip-ratio={thumbRatio.toFixed(3)}
            onPointerDown={onTrackPointerDown}
            onPointerMove={onTrackPointerMove}
            onPointerUp={onTrackPointerUp}
            onPointerCancel={onTrackPointerUp}
            onClick={onTrackClick}
          >
            <div className="composer-effort-slider-stops" aria-hidden="true">
              {displayLevels.map((level, index) => (
                <EffortSliderStop
                  key={level}
                  level={level}
                  isCurrent={level === displayLevel}
                  leftPercent={thumbInsetPercent(
                    getStopPosition(index, displayLevels.length),
                    trackWidthPx,
                    EFFORT_THUMB_WIDTH_PX,
                  )}
                />
              ))}
            </div>

            <div className="composer-effort-slider-track" aria-hidden="true" />

            <EffortMaxField timeline={maxTimeline} thumbRatio={thumbRatio} onTimelineComplete={onMaxTimelineComplete} />

            <div
              className={`composer-effort-slider-thumb${isDragging ? ' is-dragging' : ''}`}
              {...thumbDynStyle}
              role="slider"
              tabIndex={0}
              aria-valuemin={0}
              aria-valuemax={displayLevels.length - 1}
              aria-valuenow={displayIndex}
              aria-valuetext={reasoningLabel}
              onKeyDown={onThumbKeyDown}
            />

            {isDragging ? (
              <span className="composer-effort-slider-tooltip" {...tooltipDynStyle}>
                {tooltipLabel}
              </span>
            ) : null}
          </div>

          <div className="composer-effort-slider-labels" aria-hidden="true">
            <span>{t('composer.effort.faster')}</span>
            <span>{t('composer.effort.smarter')}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
};
