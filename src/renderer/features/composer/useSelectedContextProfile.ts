import { resolvedCapability } from '../../lib/capabilityResolution';
import { useAppSettingsStore } from '../../stores/appSettingsStore';
import { useComposerTurnControls } from './ComposerTurnControlsContext';
import { resolveSelectedContextProfile, type SelectedContextProfile } from './selectedContextProfile';

export type { SelectedContextProfile };

export function useSelectedContextProfile(): SelectedContextProfile | null {
  const { capabilityState, turnControls: controls } = useComposerTurnControls();
  const compactionThresholdPercent = useAppSettingsStore(
    (state) => state.settings.agentRuntime.context.compactionThresholdPercent,
  );
  const capability = resolvedCapability(capabilityState);
  if (!capability) return null;
  return resolveSelectedContextProfile(capability, controls, compactionThresholdPercent);
}
