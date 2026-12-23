import { describe, expect, it } from 'vitest';
import { shellTool } from '../tools/primitives/ShellTool';
import { RDC_PROBE_TOOL_SPEC } from './RdcProbeTool';
import {
  admitToolCall,
  ORCHESTRATOR_REPLAY_DENIAL,
  orchestratorReplayDenial,
  validateToolArguments,
  type ValidatedToolCall,
} from './ToolCallAdmission';
import type { AgentTool } from '../agent/AgentTool';
import type { EffectiveRuntimePlan } from '../EffectiveRuntimePlan';

const rdcProbe = { name: 'rdc_probe', spec: RDC_PROBE_TOOL_SPEC } as unknown as AgentTool;

function call(tool: AgentTool, args: Record<string, unknown>): ValidatedToolCall {
  return { toolCall: { type: 'toolCall', id: 'call-1', name: tool.name, arguments: args }, tool, args };
}

function plan(orchestratorOnly: boolean): EffectiveRuntimePlan {
  return { orchestratorOnly } as EffectiveRuntimePlan;
}

describe('orchestratorReplayDenial', () => {
  it('denies replay queries and native operations while General orchestrates an approved execution', () => {
    const denied = [
      call(rdcProbe, { action: 'probe', rdc: { operation: 'rd.event.search_actions', args: {} } }),
      call(rdcProbe, { action: 'preview_status' }),
      call(shellTool as unknown as AgentTool, { rdc: { operation: 'pixel_history', args: {} } }),
      call(shellTool as unknown as AgentTool, { rdc: { discovery: true } }),
    ];
    for (const item of denied)
      expect(orchestratorReplayDenial(item, plan(true))).toEqual({
        code: 'ORCHESTRATOR_REPLAY_DENIED',
        reason: ORCHESTRATOR_REPLAY_DENIAL,
      });
  });

  it('keeps capture lifecycle, offline probes, catalog queries and host commands with General', () => {
    const allowed = [
      call(rdcProbe, { action: 'capture_select', inputId: 'input-1' }),
      call(rdcProbe, { action: 'probe', rdc: { discovery: { kind: 'search', query: 'pixel history' } } }),
      call(rdcProbe, { action: 'capture_restore' }),
      call(rdcProbe, { action: 'capture_recover' }),
      call(rdcProbe, { action: 'doctor' }),
      call(shellTool as unknown as AgentTool, { command: 'git status' }),
    ];
    for (const item of allowed) expect(orchestratorReplayDenial(item, plan(true))).toBeNull();
  });

  it('leaves turns outside an approved execution untouched', () => {
    const query = call(rdcProbe, { action: 'probe', rdc: { operation: 'rd.event.search_actions', args: {} } });
    expect(orchestratorReplayDenial(query, plan(false))).toBeNull();
    expect(orchestratorReplayDenial(query, undefined)).toBeNull();
  });
});

describe('validateToolArguments', () => {
  it('gives a deferred tool its parameter schema when the call does not fit it', () => {
    const tool = {
      name: 'mcp__kb__search',
      description: 'search',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      spec: RDC_PROBE_TOOL_SPEC,
    } as unknown as AgentTool;
    const result = validateToolArguments(tool, { type: 'toolCall', id: 'c', name: tool.name, arguments: {} });
    expect(result.ok).toBe(false);
    const text = JSON.stringify(result.ok ? null : result.result);
    expect(text).toContain('TOOL_SCHEMA_VIOLATION');
    expect(text).toContain('Parameters of mcp__kb__search');
    expect(text).toContain('required');
  });
});

describe('admitToolCall under a Skill allowed-tools list', () => {
  const turnComplete = { name: 'turn_complete', spec: RDC_PROBE_TOOL_SPEC } as unknown as AgentTool;
  const grep = { name: 'grep', spec: RDC_PROBE_TOOL_SPEC } as unknown as AgentTool;
  const scope = {
    agentId: 'general',
    sessionId: 's',
    runtimeContext: undefined,
    plan: undefined,
    effectiveToolAllowlist: ['*'],
    tools: new Map([
      ['turn_complete', turnComplete],
      ['grep', grep],
    ]),
    activeSkillAllowlist: new Set(['read_file']),
    planActivatedDeferredTools: new Set<string>(),
    reservedCallIds: new Set<string>(),
  };
  const deps = {
    slots: {} as never,
    activeTurns: { getActiveTurn: () => null },
    toolPolicy: {
      isAllowedForRuntime: () => true,
      matchesToolAllowlist: (name: string, list: string[]) => list.includes(name),
    },
  };
  const admit = (name: string) =>
    admitToolCall(
      deps,
      scope as never,
      { type: 'toolCall', id: 'c', name, arguments: {} } as never,
      (async () => ({ denied: true })) as never,
      () => undefined,
    );

  it('admits turn_complete although the Skill does not list it, and still denies a work tool it does not list', () => {
    expect(admit('turn_complete')).toMatchObject({ ok: true });
    expect(admit('grep')).toMatchObject({ ok: false });
  });
});
