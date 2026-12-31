import { describe, expect, it } from 'vitest';
import { toolToDefinition } from '../agent/AgentTool';
import { searchTools } from '../tools/ToolSearch';
import { shellTool } from '../tools/primitives/ShellTool';
import { resolveGpuToolCapabilities } from '../../gpu-tool/GpuToolCapabilities';
import { createTurnCompletionTool } from './TurnControlTools';
import { createGpuTool } from './GpuTool';
import { admitToolCall, validateToolArguments, type ValidatedToolCall } from './ToolCallAdmission';
import type { AgentTool } from '../agent/AgentTool';
const readSpec = { isReadOnly: true, concurrency: 'shared', isDestructive: false } as const;

function call(tool: AgentTool, args: Record<string, unknown>): ValidatedToolCall {
  return { toolCall: { type: 'toolCall', id: 'call-1', name: tool.name, arguments: args }, tool, args };
}

it('narrows approved General before validation and keeps only catalog, offline actions and approved controls', () => {
  const capabilities = resolveGpuToolCapabilities({
    agentId: 'general',
    accessCeiling: 'full',
    lease: 'owned',
    delegated: false,
    orchestratorOnly: true,
    captureScope: true,
  })!;
  const tool = createGpuTool('s', 'p', capabilities) as unknown as AgentTool;
  for (const args of [{ operation: 'event.search_actions', args: {} }, { action: 'preview_status' }])
    expect(validateToolArguments(tool, call(tool, args).toolCall).ok).toBe(false);
  for (const args of [
    { action: 'capture_select', inputId: 'input-1' },
    { discovery: { kind: 'search', query: 'pixel history' } },
    { action: 'capture_restore' },
    { action: 'capture_recover' },
    { action: 'doctor' },
  ])
    expect(validateToolArguments(tool, call(tool, args).toolCall).ok).toBe(true);
  const shell = shellTool as unknown as AgentTool;
  expect(
    validateToolArguments(shell, call(shell, { gpu: { operation: 'event.search_actions', args: {} } }).toolCall).ok,
  ).toBe(false);
});

describe('validateToolArguments', () => {
  it('publishes the same closed completion contract through discovery and guides a single correction', () => {
    const tool = createTurnCompletionTool();
    const { parameters, description } = toolToDefinition(tool);
    const fields = Object.keys(parameters.properties!.result.properties!);
    expect(parameters.properties!.result.required).toEqual(fields);
    for (const key of fields) expect(description).toContain('result.' + key);
    const minimal = { disposition: 'completed' };
    expect(validateToolArguments(tool, call(tool, minimal).toolCall)).toEqual({ ok: true, value: minimal });
    expect(searchTools([tool]).matches[0].parameters).toEqual(parameters);
    expect(parameters.additionalProperties).toBe(false);
    expect(parameters.properties!.evidenceRefs.items!.additionalProperties).toBe(false);
    expect(parameters.properties!.result.properties!.outputs.additionalProperties).toBeUndefined();
    const misplaced = { disposition: 'completed', counterevidence: [], unresolved: [] };
    const invalid = validateToolArguments(tool, call(tool, misplaced).toolCall);
    if (invalid.ok) throw new Error('Flat completion fields must be rejected');
    const feedback = JSON.stringify(invalid.result);
    expect(feedback).toContain('args.result.counterevidence');
    expect(feedback).toContain('args.result.unresolved');
    const result = {
      summary: 'Checked',
      outputs: { report: 'done' },
      counterevidence: [],
      unresolved: [],
      scope: 'web',
      sideEffects: [],
      recoveryState: [],
    };
    const args = { disposition: 'completed', result };
    expect(validateToolArguments(tool, call(tool, args).toolCall)).toEqual({ ok: true, value: args });
  });

  it('gives a deferred tool its parameter schema when the call does not fit it', () => {
    const tool = {
      name: 'mcp__kb__search',
      description: 'search',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      spec: readSpec,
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
  const turnComplete = { name: 'turn_complete', spec: readSpec } as unknown as AgentTool;
  const grep = { name: 'grep', spec: readSpec } as unknown as AgentTool;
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
    nestedExchanges: new Map(),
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
