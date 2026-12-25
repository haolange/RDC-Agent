import React, { useCallback, useEffect, useRef, useState } from 'react';
import { usePresence } from '../../ui/usePresence';
import { useI18n } from '../../i18n';
import { Icon } from '../../ui/Icon';
import { Pill } from '../../ui/Pill';
import { OverflowFade } from '../../ui/OverflowFade';
import { useComposerEffectiveModel } from '../../hooks/useComposerEffectiveModel';
import { useAppSettingsStore } from '../../stores/appSettingsStore';
import { useOverlayLayer } from '../../lib/overlayStack';
import { useDismissable } from '../../lib/useDismissable';
import { Chevron } from '../../ui/Chevron';
import { EFFORT_LABEL_KEYS } from '../../lib/reasoningLabels';
import { useComposerMenu } from './useComposerMenuRegistry';
import { useComposerTurnControls } from './ComposerTurnControlsContext';
import { useComposerModelPickerOptions } from './useComposerModelPickerOptions';
import { buildModelEffortCapsulePresentation } from './effortControlParts';
import { useComposerEffortControl } from './useComposerEffortControl';
import { ComposerModelEffortPanel } from './ComposerModelEffortPanel';
import { ComposerModelPickerPanel } from './ComposerModelPickerPanel';
import { nextComposerModelEffortView, type ComposerModelEffortView } from './composerModelEffortView';
import type { PreparedTurnContextSummary } from '@shared/types/session';
import type { SessionRecord } from '@shared/types/session';

export interface ComposerModelSaveState {
  saving: boolean;
  error?: string;
  retry?: () => void;
}

function buildPillTooltip(input: {
  unavailable: boolean;
  waiting: boolean;
  providerLabel?: string;
  modelLabel: string;
  capsuleTitle: string;
  unavailableText: string;
  preparingText: string;
}): string {
  const prefix = input.providerLabel ? `${input.providerLabel} · ` : '';
  if (input.unavailable) return `${prefix}${input.modelLabel} · ${input.unavailableText}`;
  const baseTitle = `${prefix}${input.capsuleTitle}`;
  return input.waiting ? `${baseTitle} · ${input.preparingText}` : baseTitle;
}

function useModelLabel(
  agentId: string,
  currentSession: SessionRecord | null,
  frozen?: PreparedTurnContextSummary | null,
) {
  const { t } = useI18n();
  const { options, loading } = useComposerModelPickerOptions(
    useAppSettingsStore((state) => state.settings.llm.providers),
  );
  const { effective, hasChoice } = useComposerEffectiveModel(agentId, currentSession);
  const selected = frozen ? { providerId: frozen.route.providerId, modelId: frozen.route.effectiveModelId } : effective;
  const currentOption = hasChoice
    ? options.find((option) => option.providerId === selected?.providerId && option.modelId === selected.modelId)
    : undefined;
  const modelLabel =
    !hasChoice && effective
      ? t('composer.model.agentDefault')
      : (currentOption?.label ?? selected?.modelId ?? t('settings.selectModelPlaceholder'));
  return { modelLabel, hasChoice, currentOption, selected, loading: loading && !currentOption && !effective };
}

export const ComposerModelEffortControl: React.FC<{
  agentId: string;
  currentSession: SessionRecord | null;
  disabled?: boolean;
  prepared?: PreparedTurnContextSummary | null;
  preparing?: boolean;
  onSaveStateChange?: (state: ComposerModelSaveState) => void;
}> = ({ agentId, currentSession, disabled = false, onSaveStateChange, prepared, preparing = false }) => {
  const { t } = useI18n();
  const controlsState = useComposerTurnControls();
  const menu = useComposerMenu('modelEffort');
  const open = menu.open;
  const [view, setView] = useState<ComposerModelEffortView>('effort');
  const menuRef = useRef<HTMLDivElement | null>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const previousViewRef = useRef(view);
  const [saveState, setSaveState] = useState<ComposerModelSaveState>({ saving: false });
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const handleSaveState = useCallback((state: ComposerModelSaveState) => {
    if (!mounted.current) return;
    setSaveState(state);
  }, []);
  const effort = useComposerEffortControl({
    open,
    view,
    disabled,
    menuRef,
    popupRef,
  });
  const controlSaveError = controlsState.saveState.error ? t('composer.model.saveFailed') : undefined;
  useEffect(() => {
    onSaveStateChange?.({
      saving: saveState.saving || controlsState.saveState.saving,
      error: saveState.error || controlSaveError,
      retry: controlsState.saveState.error ? controlsState.retrySave : undefined,
    });
  }, [saveState, controlsState.saveState, controlsState.retrySave, controlSaveError, onSaveStateChange]);
  const frozen = disabled ? prepared : null;
  const { modelLabel, hasChoice, currentOption, selected, loading } = useModelLabel(agentId, currentSession, frozen);
  const unavailable = !frozen && controlsState.capabilityState.status === 'unavailable';
  const waiting = disabled && preparing && !frozen;
  const displayedControls = frozen?.controls ?? effort.turnControls;
  const displayedEffort = frozen ? t(EFFORT_LABEL_KEYS[displayedControls.reasoningLevel]) : effort.effortLabel;
  const capsule = buildModelEffortCapsulePresentation({
    modelLabel,
    reasoningLabel: t('composer.effort.reasoningValue', { level: displayedEffort }),
    maxContextMode: !unavailable && displayedControls.maxContextMode,
    maxContextLabel: t('composer.effort.maxContext'),
    fastModel: !unavailable && displayedControls.fastModel,
    fastModelLabel: t('composer.effort.fastModel'),
  });
  // No level beside a model that cannot reason, or beside the "choose a model" placeholder.
  const showReasoningLevel = !unavailable && Boolean(selected) && (Boolean(frozen) || !effort.reasoningLockedDisabled);
  const title = buildPillTooltip({
    unavailable,
    waiting,
    providerLabel: currentOption?.providerLabel,
    modelLabel,
    capsuleTitle: capsule.title,
    unavailableText: t('composer.model.unavailable'),
    preparingText: t('composer.model.preparing'),
  });
  const presence = usePresence(open, popupRef);

  const assignMenuRoot = useCallback(
    (node: HTMLDivElement | null) => {
      menuRef.current = node;
      menu.setRoot(node);
    },
    [menu],
  );
  const assignMenuTrigger = useCallback(
    (node: HTMLButtonElement | null) => {
      menu.setTrigger(node);
    },
    [menu],
  );

  useEffect(() => {
    if (!presence.mounted) setView(nextComposerModelEffortView('menu-closed'));
  }, [presence.mounted]);

  useEffect(() => {
    const previous = previousViewRef.current;
    previousViewRef.current = view;
    if (open && previous === 'models' && view === 'effort') {
      popupRef.current
        ?.querySelector<HTMLButtonElement>('[data-testid="composer-model-effort-open-picker"]')
        ?.focus({ preventScroll: true });
    }
  }, [open, view]);

  // The model list is a layer over the effort panel: Escape steps back to the panel, a press outside closes the menu.
  const modelsOpen = open && view === 'models';
  const { layerId: modelsLayer } = useOverlayLayer(modelsOpen);
  useDismissable({
    open: modelsOpen,
    layerId: modelsLayer,
    inside: () => [menuRef.current],
    onDismiss: (reason) => {
      if (reason === 'outside') menu.close();
      else setView(nextComposerModelEffortView('escape'));
    },
  });

  return (
    <div ref={assignMenuRoot} className="composer-model-effort-menu" data-popup={presence.state}>
      <Pill
        ref={assignMenuTrigger}
        className={`composer-model-effort-pill ${open ? 'is-open' : ''}${hasChoice ? ' is-override' : ''}${effort.selectedLevel === 'max' ? ' is-level-max' : ''}`}
        selected={open}
        data-testid="composer-model-effort-pill"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-tooltip={title}
        aria-label={title}
        disabled={disabled || saveState.saving || controlsState.saveState.saving}
        onClick={() => menu.toggle()}
      >
        {capsule.showFast ? (
          <span className="composer-model-effort-pill-mode" data-mode="fast" aria-hidden="true">
            <Icon name="lightning" size={14} />
          </span>
        ) : null}
        {capsule.showMax ? (
          <span className="composer-model-effort-pill-mode" data-mode="max-context" aria-hidden="true">
            <Icon name="max-mode" size={14} />
          </span>
        ) : null}
        <OverflowFade className="composer-model-effort-pill-model" text={capsule.modelLabel} />
        {showReasoningLevel ? (
          <span className="composer-model-effort-pill-level" data-tooltip={capsule.reasoningLabel}>
            {displayedEffort}
          </span>
        ) : null}
        <span className="composer-model-effort-pill-caret" aria-hidden="true">
          <Chevron direction="down" size={12} />
        </span>
      </Pill>

      {presence.mounted && view === 'effort' ? (
        <ComposerModelEffortPanel
          popupRef={popupRef}
          popupShiftPx={effort.popupShift}
          trackRef={effort.trackRef}
          modelLabel={loading ? t('composer.model.loading') : modelLabel}
          providerId={currentOption?.providerId}
          providerLabel={currentOption?.providerLabel}
          onOpenModels={() => setView(nextComposerModelEffortView('open-models'))}
          capabilityStateDetail={
            controlsState.saveState.error ? t('composer.model.saveFailed') : effort.capabilityStateDetail
          }
          canRetryCapability={Boolean(controlsState.saveState.error) || effort.canRetryCapability}
          capabilityRefreshing={effort.capabilityRefreshing}
          capabilityRetryLabel={
            controlsState.saveState.error ? t('composer.model.retrySave') : effort.capabilityRetryLabel
          }
          onRetryCapability={controlsState.saveState.error ? controlsState.retrySave : effort.retryCapability}
          hasAdjustableReasoning={effort.hasAdjustableReasoning}
          reasoningLabel={displayedEffort}
          displayLevel={effort.displayLevel}
          displayLevels={effort.displayLevels}
          displayIndex={effort.displayIndex}
          isDragging={effort.isDragging}
          showMaxTrack={effort.showMaxTrack}
          exitingMaxPhase={effort.exitingMaxPhase}
          maxTimeline={effort.maxTimeline}
          thumbRatio={effort.thumbRatio}
          thumbPercent={effort.thumbPercent}
          tooltipLeftPercent={effort.tooltipLeftPercent}
          tooltipLabel={effort.tooltipLabel}
          trackWidthPx={effort.trackWidthPx}
          positionTransitionsReady={effort.positionTransitionsReady}
          maxContextAvailable={effort.maxContextAvailable}
          maxContextStatusLabel={effort.maxContextStatusLabel}
          fastModelAvailable={effort.fastAvailable}
          fastModelStatusLabel={effort.fastModelStatusLabel}
          maxContextMode={effort.turnControls.maxContextMode}
          fastModel={effort.turnControls.fastModel}
          onTrackPointerDown={effort.sliderHandlers.handleTrackPointerDown}
          onTrackPointerMove={effort.sliderHandlers.handleTrackPointerMove}
          onTrackPointerUp={effort.sliderHandlers.handleTrackPointerUp}
          onTrackClick={effort.sliderHandlers.handleTrackClick}
          onThumbKeyDown={effort.sliderHandlers.handleThumbKeyDown}
          onSelectLevel={effort.commitEffort}
          onToggleMaxContext={effort.toggleMaxContext}
          onToggleFastModel={effort.toggleFastModel}
          onMaxTimelineComplete={effort.completeMaxTimeline}
        />
      ) : null}

      {presence.mounted && view === 'models' ? (
        <ComposerModelPickerPanel
          agentId={agentId}
          currentSession={currentSession}
          popupRef={popupRef}
          popupShiftPx={effort.popupShift}
          onChosen={() => setView(nextComposerModelEffortView('chosen'))}
          onSaveStateChange={handleSaveState}
        />
      ) : null}
    </div>
  );
};
