import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useI18n } from '../../i18n';
import {
  hasSelectableFastMode,
  hasSelectableMaxContext,
  isFastModeUnverified,
  isMaxContextUnverified,
} from '../../lib/turnControlsUtils';
import { EFFORT_LABEL_KEYS } from '../../lib/reasoningLabels';
import { capabilityStatusPresentation } from './capabilityPresentation';
import {
  buildDisplaySelections,
  clampSliderRatio,
  getStopPosition,
  resolveNearestSnapLevel,
  resolveSelectedLevel,
} from './effortControlParts';
import { buildEffortCapabilityStatusLabels } from './effortControlStatusLabels';
import { clampCenteredTooltipPercent, EFFORT_THUMB_WIDTH_PX, thumbInsetPercent } from './effortSliderGeometry';
import { createEffortSliderHandlers } from './effortSliderHandlers';
import { useEffortPopupLayout } from './useEffortPopupLayout';
import { useMaxVisualController } from './useMaxVisualController';
import { useComposerTurnControls } from './ComposerTurnControlsContext';
import type { ReasoningControl, ReasoningSelection } from '@shared/types/modelCapability';
import type { CapabilityResolutionState } from '../../lib/capabilityResolution';
import type { EffectiveModel } from '@shared/types/providerCapability';

function resolveEffortCopy(input: {
  capability: EffectiveModel | null;
  capabilityReady: boolean;
  capabilityState: CapabilityResolutionState;
  reasoningControl: ReasoningControl | null;
  agentReasoning?: ReasoningSelection;
  turnReasoning: ReasoningSelection;
  reasoningLockedDisabled: boolean;
  selectedLevel: ReasoningSelection;
  t: ReturnType<typeof useI18n>['t'];
}) {
  const {
    capability,
    capabilityReady,
    capabilityState,
    reasoningControl,
    agentReasoning,
    turnReasoning,
    reasoningLockedDisabled,
    selectedLevel,
    t,
  } = input;
  const reasoningKind = reasoningControl?.kind;
  const reasoningUnavailable = Boolean(
    capability &&
    capabilityReady &&
    (selectedLevel !== turnReasoning || (reasoningKind === 'unknown' && agentReasoning === turnReasoning)),
  );
  const effortLabel =
    reasoningKind === 'unknown'
      ? t('composer.effort.providerManaged')
      : reasoningKind === 'none'
        ? t('composer.effort.levelOff')
        : reasoningUnavailable
          ? t('composer.effort.reasoningUnavailable', { level: t(EFFORT_LABEL_KEYS[turnReasoning]) })
          : t(reasoningLockedDisabled ? 'composer.effort.levelOff' : EFFORT_LABEL_KEYS[selectedLevel]);
  const statusPresentation = capabilityStatusPresentation(capabilityState);
  const capabilityStateDetail = statusPresentation.detailKey
    ? t(statusPresentation.detailKey)
    : !capabilityReady
      ? undefined
      : reasoningKind === 'unknown'
        ? t('composer.effort.reasoningUnverifiedHint')
        : reasoningKind === 'always-on'
          ? t('composer.effort.reasoningFixedHint')
          : reasoningKind === 'none'
            ? t(
                reasoningUnavailable
                  ? 'composer.effort.reasoningUnavailableHint'
                  : 'composer.effort.reasoningNoLevelsHint',
              )
            : reasoningUnavailable
              ? t('composer.effort.reasoningUnavailableHint')
              : undefined;
  return { effortLabel, statusPresentation, capabilityStateDetail };
}

export function useComposerEffortControl(options: {
  open: boolean;
  view: string;
  disabled: boolean;
  menuRef: RefObject<HTMLDivElement | null>;
  popupRef: RefObject<HTMLDivElement | null>;
}) {
  const { open, disabled, menuRef, popupRef } = options;
  const { t } = useI18n();
  const { turnControls, agentReasoning, capability, capabilityState, retryCapability, updateTurnControls } =
    useComposerTurnControls();
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const [snapLevel, setSnapLevel] = useState<ReasoningSelection | null>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const dragActiveRef = useRef(false);
  const suppressClickRef = useRef(false);
  const pointerFrameRef = useRef(0);
  const pendingDragRatioRef = useRef<number | null>(null);
  const isDragging = dragRatio !== null;
  const reasoningControl = capability?.controls.reasoning ?? null;
  const capabilityReady = capabilityState.status === 'ready' || capabilityState.status === 'refreshing';
  const capabilityKey = capability ? `${capability.providerId}:${capability.modelId}` : 'pending';
  const displayLevels = useMemo(() => buildDisplaySelections(reasoningControl), [reasoningControl]);
  const displayLevelsKey = displayLevels.join('|');
  const reasoningLockedDisabled =
    !reasoningControl || reasoningControl.kind === 'unknown' || reasoningControl.kind === 'none';
  const hasAdjustableReasoning =
    !disabled && !reasoningLockedDisabled && displayLevels.length > 1 && reasoningControl.kind !== 'always-on';
  const selectedLevel = resolveSelectedLevel(turnControls.reasoningLevel, reasoningControl, displayLevels);

  useEffect(() => {
    if (snapLevel !== null && selectedLevel === snapLevel) setSnapLevel(null);
  }, [selectedLevel, snapLevel]);

  const validSnapLevel = snapLevel && displayLevels.includes(snapLevel) ? snapLevel : null;
  const displayLevel = isDragging
    ? resolveNearestSnapLevel(dragRatio, displayLevels)
    : (validSnapLevel ?? selectedLevel);
  const displayIndex = Math.max(0, displayLevels.indexOf(displayLevel));
  const thumbRatio = isDragging ? clampSliderRatio(dragRatio) : getStopPosition(displayIndex, displayLevels.length);
  const { showMaxTrack, exitingMaxPhase, maxTimeline, resetMaxVisual, applyCommittedLevelVisual, completeMaxTimeline } =
    useMaxVisualController({ open, isDragging, displayLevel, selectedLevel });

  useEffect(() => {
    setSnapLevel(null);
    setDragRatio(null);
    dragActiveRef.current = false;
    pendingDragRatioRef.current = null;
    if (pointerFrameRef.current) {
      window.cancelAnimationFrame(pointerFrameRef.current);
      pointerFrameRef.current = 0;
    }
    resetMaxVisual();
  }, [capabilityKey, displayLevelsKey, resetMaxVisual]);

  useEffect(
    () => () => {
      if (pointerFrameRef.current) window.cancelAnimationFrame(pointerFrameRef.current);
    },
    [],
  );

  const { effortLabel, statusPresentation, capabilityStateDetail } = resolveEffortCopy({
    capability,
    capabilityReady,
    capabilityState,
    reasoningControl,
    agentReasoning,
    turnReasoning: turnControls.reasoningLevel,
    reasoningLockedDisabled,
    selectedLevel,
    t,
  });
  const tooltipLabel = t(reasoningLockedDisabled ? 'composer.effort.levelOff' : EFFORT_LABEL_KEYS[displayLevel]);
  const capabilityStateLabel = statusPresentation.labelKey ? t(statusPresentation.labelKey) : undefined;
  const canRetryCapability = capabilityState.status === 'error';
  const { maxContextStatusLabel, fastModelStatusLabel } = buildEffortCapabilityStatusLabels({
    capability,
    capabilityReady,
    capabilityStateLabel,
    maxTierUnverified: isMaxContextUnverified(capability),
    fastUnverified: isFastModeUnverified(capability),
    t,
  });
  const trackObserveKey = [
    options.view,
    capabilityStateLabel ?? '',
    reasoningLockedDisabled ? '1' : '0',
    hasAdjustableReasoning ? '1' : '0',
    displayLevelsKey,
  ].join('|');
  const layout = useEffortPopupLayout({ open, menuRef, popupRef, trackRef, trackObserveKey });
  const thumbPercent = thumbInsetPercent(thumbRatio, layout.trackWidthPx, EFFORT_THUMB_WIDTH_PX);
  const tooltipLeftPercent = clampCenteredTooltipPercent(
    thumbPercent,
    layout.trackWidthPx,
    Math.max(96, Math.ceil(tooltipLabel.length * 8 + 24)),
  );

  const commitEffort = useCallback(
    (level: ReasoningSelection) => {
      if (!displayLevels.includes(level)) return;
      setSnapLevel(level);
      updateTurnControls({ reasoningLevel: level });
      applyCommittedLevelVisual(level);
    },
    [applyCommittedLevelVisual, displayLevels, updateTurnControls],
  );

  return {
    turnControls,
    selectedLevel,
    effortLabel,
    /** The model has no reasoning switch or levels; the Composer shows no reasoning level for it. */
    reasoningLockedDisabled,
    displayLevel,
    displayLevels,
    displayIndex,
    hasAdjustableReasoning,
    isDragging,
    showMaxTrack,
    exitingMaxPhase,
    maxTimeline,
    thumbRatio,
    thumbPercent,
    tooltipLeftPercent,
    tooltipLabel,
    trackWidthPx: layout.trackWidthPx,
    positionTransitionsReady: layout.positionTransitionsReady,
    popupShift: layout.popupShift,
    trackRef,
    capabilityStateDetail,
    canRetryCapability,
    capabilityRefreshing: statusPresentation.refreshing,
    capabilityRetryLabel: t('composer.effort.capabilityRetry'),
    retryCapability,
    maxContextAvailable: capabilityReady && !disabled && hasSelectableMaxContext(capability),
    maxContextStatusLabel,
    fastAvailable: capabilityReady && !disabled && hasSelectableFastMode(capability),
    fastModelStatusLabel,
    completeMaxTimeline,
    commitEffort,
    sliderHandlers: createEffortSliderHandlers({
      trackRef,
      dragActiveRef,
      suppressClickRef,
      pointerFrameRef,
      pendingDragRatioRef,
      hasAdjustableReasoning,
      displayLevel,
      displayLevels,
      setSnapLevel,
      setDragRatio,
      commitEffort,
    }),
    toggleMaxContext: () => updateTurnControls({ maxContextMode: !turnControls.maxContextMode }),
    toggleFastModel: () => updateTurnControls({ fastModel: !turnControls.fastModel }),
  };
}
