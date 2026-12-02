import { describe, expect, it } from 'vitest';
import { createDefaultAppSettings } from '../constants/appSettingsDefaults';
import {
  applyAgentModelChanges,
  applyAgentModelOp,
  applySettingsPatchOps,
  diffAgentModels,
  type SettingsPatchView,
} from './settingsPatch';
import { resolveClosingReviewModel, resolvePermissionReviewModel } from './agentModelRoute';
import type { AgentModelSettings } from '../types/settings';

const view = (): SettingsPatchView => {
  const settings = createDefaultAppSettings();
  return {
    appearance: settings.appearance,
    layout: settings.layout,
    profile: settings.profile,
    tooling: settings.tooling,
    agentRuntime: settings.agentRuntime,
    agentModels: { default: {}, byAgent: {} },
    globalInstructions: '',
  };
};

describe('settings patch ops', () => {
  it('sets and clears one field of a binding and drops an Agent binding left empty', () => {
    let models: AgentModelSettings = { default: { model: 'a:one', reasoningLevel: 'high' }, byAgent: {} };
    models = applyAgentModelOp(models, { op: 'agentModels.setDefault', field: 'reasoningLevel', value: null });
    expect(models.default).toEqual({ model: 'a:one' });
    models = applyAgentModelOp(models, {
      op: 'agentModels.setAgentField',
      agentId: 'debugger',
      field: 'model',
      value: 'a:two',
    });
    models = applyAgentModelOp(models, {
      op: 'agentModels.setAgentField',
      agentId: 'debugger',
      field: 'reasoningLevel',
      value: 'low',
    });
    expect(models.byAgent).toEqual({ debugger: { model: 'a:two', reasoningLevel: 'low' } });
    models = applyAgentModelOp(models, { op: 'agentModels.clearAgentField', agentId: 'debugger', field: 'model' });
    expect(models.byAgent).toEqual({ debugger: { reasoningLevel: 'low' } });
    models = applyAgentModelOp(models, {
      op: 'agentModels.clearAgentField',
      agentId: 'debugger',
      field: 'reasoningLevel',
    });
    expect(models.byAgent).toEqual({});
  });

  it('sets the auto-review binding field by field, follows the default when cleared, and carries it in changes', () => {
    const start: AgentModelSettings = { default: { model: 'a:main', reasoningLevel: 'medium' }, byAgent: {} };
    let models = applyAgentModelOp(start, { op: 'agentModels.setReview', field: 'model', value: 'b:review' });
    expect(models.review).toEqual({ model: 'b:review' });
    expect(resolvePermissionReviewModel(models)).toMatchObject({
      route: { providerId: 'b', modelId: 'review' },
      reasoningLevel: 'medium',
      source: 'agent',
    });
    const changes = diffAgentModels(start, models);
    expect(changes).toEqual({ review: { model: 'b:review' } });
    expect(applyAgentModelChanges(start, changes!)).toEqual(models);
    models = applyAgentModelOp(models, { op: 'agentModels.setReview', field: 'model', value: null });
    expect(models).not.toHaveProperty('review');
    expect(resolvePermissionReviewModel(models)).toMatchObject({ route: { modelId: 'main' }, source: 'default' });
    expect(diffAgentModels({ ...start, review: { model: 'b:review' } }, models)).toEqual({ review: null });
  });

  it('sets the closing-review binding field by field and follows the execution, never the default, when cleared', () => {
    const start: AgentModelSettings = { default: { model: 'a:main', reasoningLevel: 'medium' }, byAgent: {} };
    expect(resolveClosingReviewModel(start)).toEqual({ kind: 'follow-execution' });
    let models = applyAgentModelOp(start, {
      op: 'agentModels.setClosingReview',
      field: 'reasoningLevel',
      value: 'high',
    });
    expect(resolveClosingReviewModel(models)).toEqual({ kind: 'execution-model', reasoningLevel: 'high' });
    models = applyAgentModelOp(models, { op: 'agentModels.setClosingReview', field: 'model', value: 'c:top' });
    expect(resolveClosingReviewModel(models)).toEqual({
      kind: 'model',
      route: { providerId: 'c', modelId: 'top' },
      reasoningLevel: 'high',
    });
    const changes = diffAgentModels(start, models);
    expect(changes).toEqual({ closingReview: { reasoningLevel: 'high', model: 'c:top' } });
    expect(applyAgentModelChanges(start, changes!)).toEqual(models);
    models = applyAgentModelOp(models, { op: 'agentModels.setClosingReview', field: 'model', value: null });
    models = applyAgentModelOp(models, { op: 'agentModels.setClosingReview', field: 'reasoningLevel', value: null });
    expect(models).not.toHaveProperty('closingReview');
    expect(diffAgentModels({ ...start, closingReview: { model: 'c:top' } }, models)).toEqual({ closingReview: null });
  });

  it('keeps edits of different Agents and fields made from the same starting point', () => {
    const start = view();
    const next = applySettingsPatchOps(start, [
      { op: 'agentModels.setAgentField', agentId: 'debugger', field: 'model', value: 'ollama:local-model' },
      { op: 'agentModels.setAgentField', agentId: 'analyzer', field: 'model', value: 'ollama:other-model' },
      { op: 'layout', value: { leftSidebar: { width: 300 } } },
      { op: 'layout', value: { terminal: { height: 280 } } },
    ]);
    expect(next.agentModels.byAgent).toEqual({
      debugger: { model: 'ollama:local-model' },
      analyzer: { model: 'ollama:other-model' },
    });
    expect(next.layout.leftSidebar).toEqual({ ...start.layout.leftSidebar, width: 300 });
    expect(next.layout.terminal.height).toBe(280);
    expect(next.layout.rightPanel).toBe(start.layout.rightPanel);
  });

  it('describes changed bindings only and applies them back', () => {
    const before: AgentModelSettings = {
      default: { model: 'a:one' },
      byAgent: { debugger: { model: 'a:two' }, analyzer: { model: 'a:three' } },
    };
    const after: AgentModelSettings = { default: { model: 'a:one' }, byAgent: { analyzer: { model: 'a:four' } } };
    const changes = diffAgentModels(before, after);
    expect(changes).toEqual({ byAgent: { debugger: null, analyzer: { model: 'a:four' } } });
    expect(applyAgentModelChanges(before, changes!)).toEqual(after);
    expect(diffAgentModels(after, after)).toBeUndefined();
  });
});
