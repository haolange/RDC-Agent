import { GENERAL_AGENT_ID } from '@shared/types/agent';
import { ownsReplayLifecycle, type AgentAccessCeiling } from '@shared/types/agentManifest';
import type { GpuAction } from '@shared/constants/gpuActions';
import type { ToolAccess } from '@shared/constants/toolAccess';

export interface GpuToolCapabilities {
  readonly access: ToolAccess;
  readonly operations: 'none' | 'observe' | 'execute';
  readonly discovery: 'none' | 'observe' | 'full';
  readonly actions: readonly GpuAction[];
}

/** The caller has intersected the declared Profile, Skill and policy. A child also needs a granted lease. */
export function resolveGpuToolCapabilities(input: {
  agentId: string;
  accessCeiling: AgentAccessCeiling;
  delegated: boolean;
  lease: 'offline' | 'owned' | 'delegated' | 'quarantined';
  orchestratorOnly: boolean;
  captureScope: boolean;
}): GpuToolCapabilities | null {
  if (input.delegated) {
    if (input.lease !== 'delegated') return null;
  } else if (input.agentId !== GENERAL_AGENT_ID || input.lease === 'delegated') {
    return null;
  }
  const full = input.accessCeiling === 'full';
  const live = input.lease === 'owned' || input.lease === 'delegated';
  const operations = live && !input.orchestratorOnly ? (full ? 'execute' : 'observe') : 'none';
  const actions: GpuAction[] = input.delegated ? [] : full ? ['enumerate', 'doctor', 'version'] : ['doctor', 'version'];
  if (operations !== 'none') actions.push('preview_status');
  const controls = !input.delegated && ownsReplayLifecycle(input) && (input.captureScope || input.lease !== 'offline');
  // A scoped turn can open or recover a replay without changing its frozen tools. Each call still needs a valid binding.
  const scopedControls = controls && input.captureScope;
  if (controls) {
    if (scopedControls) actions.push('capture_select', 'capture_compare');
    if (scopedControls || input.lease !== 'quarantined') actions.push('capture_restore');
    actions.push('capture_recover');
  }
  return Object.freeze({
    access: operations === 'execute' ? 'execute' : controls ? 'mutate' : 'observe',
    operations,
    discovery: live || scopedControls ? (full ? 'full' : 'observe') : 'none',
    actions: Object.freeze(actions),
  });
}
