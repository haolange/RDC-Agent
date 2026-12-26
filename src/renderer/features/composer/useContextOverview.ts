import { useAppSettingsStore } from '../../stores/appSettingsStore';
import { useComposerSessionContextStore } from '../../stores/composerSessionContextStore';
import type { ComposerController } from './useComposer';

export function useContextOverview(composer: ComposerController) {
  const handingOff = useComposerSessionContextStore((state) => !!state.handoffSuggestionRequest);
  const {
    lastKnownUsage: usage,
    usageEstimated,
    usageStale: stale,
    preparedTurnContext,
    conversationPreparationPhase: phase,
    selectedContextProfile: selectedProfile,
  } = composer;
  const prepared = phase === 'current' && !handingOff ? preparedTurnContext : null;
  const detailsExpanded = useAppSettingsStore(
    (state) => state.contextBreakdownPreference?.expanded ?? state.settings.appearance.contextBreakdownExpanded,
  );
  const detailsSaveError = useAppSettingsStore((state) => state.contextBreakdownPreference?.error);
  const setDetailsExpanded = useAppSettingsStore((state) => state.setContextBreakdownExpanded);
  return {
    usage,
    prepared,
    phase,
    selectedProfile,
    stale,
    estimated: usageEstimated && !prepared && usage !== null,
    detailsExpanded,
    detailsSaveError,
    onDetailsExpandedChange: (expanded: boolean) => {
      void setDetailsExpanded(expanded);
    },
  };
}
