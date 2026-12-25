import { mergeUiPreferences } from '../theme/uiPreferences';
import type {
  AgentModelBinding,
  AgentModelChanges,
  AgentModelSettings,
  AgentRuntimeSettings,
  LayoutPreferences,
  ProfileSettings,
  SettingsPatchOp,
  ToolingSettings,
  UiPreferences,
} from '../types/settings';

/**
 * The settings `settings:patch` can change, as one view. Main reduces it and then sanitizes each section against the
 * committed one; the renderer reduces it for its optimistic state. Both use these functions, so an op means the same
 * thing on either side.
 */
export interface SettingsPatchView {
  appearance: UiPreferences;
  layout: LayoutPreferences;
  profile: ProfileSettings;
  tooling: ToolingSettings;
  agentRuntime: AgentRuntimeSettings;
  agentModels: AgentModelSettings;
  globalInstructions: string;
}

type OpOf<K extends SettingsPatchOp['op']> = Extract<SettingsPatchOp, { op: K }>;
export type AgentModelPatchOp = OpOf<
  | 'agentModels.setDefault'
  | 'agentModels.setAgentField'
  | 'agentModels.clearAgentField'
  | 'agentModels.setReview'
  | 'agentModels.setClosingReview'
>;

/** The optional bindings beside the default and the Agents, keyed by the op that sets one of their fields. */
const OPTIONAL_BINDING_OF = {
  'agentModels.setReview': 'review',
  'agentModels.setClosingReview': 'closingReview',
} as const;
type OptionalBindingKey = (typeof OPTIONAL_BINDING_OF)[keyof typeof OPTIONAL_BINDING_OF];
const OPTIONAL_BINDING_KEYS: readonly OptionalBindingKey[] = Object.values(OPTIONAL_BINDING_OF);

export const isAgentModelPatchOp = (op: SettingsPatchOp): op is AgentModelPatchOp => op.op.startsWith('agentModels.');

/** A section's sub-object with the patched fields; an untouched one stays the same object. */
const mergeIn = <T extends object>(current: T, patch: Partial<T> | undefined): T =>
  patch ? { ...current, ...patch } : current;

export const mergeLayoutPatch = (current: LayoutPreferences, value: OpOf<'layout'>['value']): LayoutPreferences => ({
  leftSidebar: mergeIn(current.leftSidebar, value.leftSidebar),
  rightPanel: mergeIn(current.rightPanel, value.rightPanel),
  terminal: mergeIn(current.terminal, value.terminal),
  window: mergeIn(current.window, value.window),
});

export const mergeToolingPatch = (current: ToolingSettings, value: OpOf<'tooling'>['value']): ToolingSettings => {
  const webSearch = value.webSearch ?? current.webSearch;
  return {
    rdcCli: mergeIn(current.rdcCli, value.rdcCli),
    codeInterpreter: mergeIn(current.codeInterpreter, value.codeInterpreter),
    shell: mergeIn(current.shell, value.shell),
    ...(webSearch ? { webSearch } : {}),
  };
};

export const mergeAgentRuntimePatch = (
  current: AgentRuntimeSettings,
  value: OpOf<'agentRuntime'>['value'],
): AgentRuntimeSettings => ({
  permissions: mergeIn(current.permissions, value.permissions),
  context: mergeIn(current.context, value.context),
  ...(value.intelligentUi || current.intelligentUi
    ? { intelligentUi: value.intelligentUi ?? current.intelligentUi }
    : {}),
  ...(current.deliverables || value.deliverables
    ? { deliverables: { ...current.deliverables, ...value.deliverables } }
    : {}),
});

/** The stored form of the global instructions. */
export const normalizeGlobalInstructions = (text: string): string => text.trim();

function withField(
  binding: AgentModelBinding,
  field: keyof AgentModelBinding,
  value: string | null,
): AgentModelBinding {
  const next: AgentModelBinding = { ...binding };
  if (value === null) delete next[field];
  else Object.assign(next, { [field]: value });
  return next;
}

const isEmptyBinding = (binding: AgentModelBinding): boolean => !binding.model && !binding.reasoningLevel;

/** The settings with one optional binding replaced; an absent or empty one is removed so its fallback applies. */
function withOptionalBinding(
  settings: AgentModelSettings,
  key: OptionalBindingKey,
  binding: AgentModelBinding | null | undefined,
): AgentModelSettings {
  const next = { ...settings };
  if (!binding || isEmptyBinding(binding)) delete next[key];
  else next[key] = binding;
  return next;
}

/**
 * One field of one binding. An Agent, auto-review or closing-review binding left without fields is removed, so its
 * fallback applies again.
 */
export function applyAgentModelOp(settings: AgentModelSettings, op: AgentModelPatchOp): AgentModelSettings {
  if (op.op === 'agentModels.setDefault') {
    return { ...settings, default: withField(settings.default, op.field, op.value) };
  }
  if (op.op === 'agentModels.setReview' || op.op === 'agentModels.setClosingReview') {
    const key = OPTIONAL_BINDING_OF[op.op];
    return withOptionalBinding(settings, key, withField(settings[key] ?? {}, op.field, op.value));
  }
  const value = op.op === 'agentModels.setAgentField' ? op.value : null;
  const binding = withField(settings.byAgent[op.agentId] ?? {}, op.field, value);
  const byAgent = { ...settings.byAgent };
  if (isEmptyBinding(binding)) delete byAgent[op.agentId];
  else byAgent[op.agentId] = binding;
  return { ...settings, byAgent };
}

export function applySettingsPatchOp(view: SettingsPatchView, op: SettingsPatchOp): SettingsPatchView {
  switch (op.op) {
    case 'appearance':
      return { ...view, appearance: mergeUiPreferences(view.appearance, op.value) };
    case 'layout':
      return { ...view, layout: mergeLayoutPatch(view.layout, op.value) };
    case 'profile':
      return { ...view, profile: { ...view.profile, ...op.value } };
    case 'tooling':
      return { ...view, tooling: mergeToolingPatch(view.tooling, op.value) };
    case 'agentRuntime':
      return { ...view, agentRuntime: mergeAgentRuntimePatch(view.agentRuntime, op.value) };
    case 'globalInstructions':
      return { ...view, globalInstructions: normalizeGlobalInstructions(op.value) };
    default:
      return { ...view, agentModels: applyAgentModelOp(view.agentModels, op) };
  }
}

export const applySettingsPatchOps = (view: SettingsPatchView, ops: readonly SettingsPatchOp[]): SettingsPatchView =>
  ops.reduce(applySettingsPatchOp, view);

const sameBinding = (left: AgentModelBinding | undefined, right: AgentModelBinding | undefined): boolean =>
  left?.model === right?.model && left?.reasoningLevel === right?.reasoningLevel;

/** The bindings that differ between two Agent model settings; undefined when none do. */
export function diffAgentModels(before: AgentModelSettings, after: AgentModelSettings): AgentModelChanges | undefined {
  const changes: AgentModelChanges = {};
  if (!sameBinding(before.default, after.default)) changes.default = after.default;
  for (const key of OPTIONAL_BINDING_KEYS) {
    if (!sameBinding(before[key], after[key])) changes[key] = after[key] ?? null;
  }
  for (const agentId of new Set([...Object.keys(before.byAgent), ...Object.keys(after.byAgent)])) {
    if (sameBinding(before.byAgent[agentId], after.byAgent[agentId])) continue;
    (changes.byAgent ??= {})[agentId] = after.byAgent[agentId] ?? null;
  }
  const optionalChanged = OPTIONAL_BINDING_KEYS.some((key) => changes[key] !== undefined);
  return changes.default || changes.byAgent || optionalChanged ? changes : undefined;
}

/** Applies committed binding changes to Agent model settings. */
export function applyAgentModelChanges(settings: AgentModelSettings, changes: AgentModelChanges): AgentModelSettings {
  const byAgent = { ...settings.byAgent };
  for (const [agentId, binding] of Object.entries(changes.byAgent ?? {})) {
    if (binding) byAgent[agentId] = binding;
    else delete byAgent[agentId];
  }
  return OPTIONAL_BINDING_KEYS.reduce(
    (next, key) => withOptionalBinding(next, key, changes[key] === undefined ? settings[key] : changes[key]),
    { default: changes.default ?? settings.default, byAgent } as AgentModelSettings,
  );
}
