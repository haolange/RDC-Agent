import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { currentHost } from '../../platform/host';
import { createTestRequestPlan } from '../../testing/createTestRequestPlan';
import type { AgentManifestDefinition } from '@shared/types/agentManifest';

vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }));
vi.mock('../../tools/resolveConfiguredShell', () => ({
  resolveConfiguredShell: () => {
    throw new Error('SHELL_UNAVAILABLE: test stub');
  },
}));
vi.mock('../../sessions/store/sessionStores', () => ({
  sessionContextStore: { readSessionShellCwd: () => null },
}));

describe('PromptPlanBuilder', () => {
  it('builds a provenance-carrying plan without memory injection or hardcoded capabilities', async () => {
    const { PromptPlanBuilder } = await import('./PromptPlanBuilder');
    const profile = {
      id: 'ask',
      fileName: 'ask.agent.md',
      filePath: 'C:/User/.rdc-agent/agents/ask.agent.md',
      name: 'Ask',
      description: 'Read-only answers',
      argumentHint: '',
      target: 'rdc-agent',
      icon: 'message-orbit',
      accent: '#38c6f4',
      disableModelInvocation: false,
      userInvocable: true,
      tools: ['read_file'],
      skills: ['debug'],
      mcpServers: [],
      agents: [],
      handoffs: [],
      metadata: {},
      instructions: 'Answer from current evidence.',
      builtin: false,
      enabled: true,
    } satisfies AgentManifestDefinition;
    const skillPath = path.join(process.cwd(), 'resources', 'agent-runtime', 'skills', 'debug', 'SKILL.md');
    const input: import('./PromptPlanBuilder').PromptPlanInput = {
      profile,
      scopedInstructions: {
        sources: [
          {
            id: 'project:RDC.md',
            scope: 'project',
            sourcePath: 'D:/Project/RDC.md',
            sourceHash: 'hash',
            content: 'Project instruction',
            byteLength: 19,
            precedence: 0,
          },
        ],
        totalBytes: 19,
        diagnostics: [],
      },
      preloadedSkills: [
        {
          id: 'debug',
          name: 'debug',
          description: 'Debug',
          allowedTools: ['read_file'],
          scope: 'builtin',
          sourcePath: skillPath,
          sourceHash: 'skill-hash',
          effectiveStatus: 'effective',
          instructions: fs.readFileSync(skillPath, 'utf8'),
        },
      ],
      skillCatalog: [],
      tools: ['read_file'],
      workDir: 'D:/Project',
      routeCapability: {
        providerId: 'deepseek',
        modelId: 'deepseek-v4',
        toolCallingMode: 'native-structured',
        reasoningVisibility: 'none',
        reasoningDelivery: 'stream-full',
        reasoningContract: {
          semantic: 'raw',
          source: 'deepseek-reasoning-content',
          displayLabel: 'Raw reasoning',
          carrier: 'reasoning-content',
          artifactFormat: 'deepseek.reasoning-content',
          artifactVersion: 'v1',
          compatibilityGroup: 'test',
          continuation: 'exact-execution',
        },
        supportsStreaming: true,
        supportsToolResults: true,
        toolCallingEvidence: 'supported',
        toolCallingUnverified: false,
        visionInputMode: 'disabled',
        structuredOutputMode: 'native',
      },
      permissionConstraints: {
        readableRoots: [],
        writableRoots: [],
        allowedCommandPrefixes: [],
        deniedCommandPrefixes: [],
      },
      currentDate: '2026-07-11',
      timeZone: 'Asia/Shanghai',
    };
    const plan = new PromptPlanBuilder().build(input);
    expect(plan.segments.some((segment) => segment.kind === 'scoped-instruction')).toBe(true);
    expect(plan.segments.some((segment) => segment.kind === 'preloaded-skill')).toBe(true);
    expect(plan.systemPrompt).toContain('Effective Tools\n- read_file');
    expect(plan.systemPrompt).toContain('Declared handoffs (main-resolved profile metadata): []');
    expect(plan.systemPrompt).toContain('Methods used as knowledge remain discoverable and readable with skill_read');
    // Only the file tools the turn has are named; read-before-write needs a write tool, the shell note needs shell.
    expect(plan.segments.find((segment) => segment.id === 'core:file-tool-routing')?.content).toBe(
      'Use read_file for file I/O.',
    );
    const writer = new PromptPlanBuilder().build({ ...input, tools: ['read_file', 'edit_file', 'shell'] });
    expect(writer.segments.find((segment) => segment.id === 'core:file-tool-routing')?.content).toBe(
      'Use read_file / edit_file for file I/O. Before editing or overwriting an existing file, successfully read_file the same realpath in this session; after restart read again. File I/O through shell.command is denied.',
    );
    const toolless = new PromptPlanBuilder().build({ ...input, tools: ['runtime_context'] });
    expect(toolless.segments.some((segment) => segment.id === 'core:file-tool-routing')).toBe(false);
    expect(plan.systemPrompt).not.toContain('MEMORY.md');
    expect(plan.systemPrompt).not.toContain('Read and write files in the workspace');
    // 空 skill catalog 时省略 skill-catalog 段。
    expect(plan.segments.some((segment) => segment.kind === 'skill-catalog')).toBe(false);
    expect(plan.systemPrompt).not.toContain('# Available Skills');
    expect(plan.systemPrompt).toContain('No Tasks tools are available in this turn.');
    expect(plan.systemPrompt).toContain(`Host OS: ${currentHost().platform}`);
    expect(plan.systemPrompt).toContain('Shell: unavailable');
    expect(plan.systemPrompt).toContain('Shell cwd: D:/Project');

    const limitsPlan = new PromptPlanBuilder().build({
      ...input,
      profileCatalog: [
        profile,
        { id: 'executor', enabled: true, maxTurns: 50, investigationWrites: ['evidence', 'experiment'] },
        { id: 'disabled-profile', enabled: false, maxTurns: 500 },
      ],
    });
    const profileLimits = limitsPlan.segments.find((segment) => segment.id === 'runtime:profile-limits');
    expect(profileLimits).toMatchObject({ kind: 'runtime-fact', stability: 'volatile' });
    expect(profileLimits?.content).toContain(
      '"agentId":"executor","ordinaryProviderLoopCeiling":50,"source":"profile","delegatedInvestigationWrites":["evidence","experiment"]',
    );
    expect(profileLimits?.content).toContain('"agentId":"ask","ordinaryProviderLoopCeiling":null');
    expect(profileLimits?.content).not.toContain('disabled-profile');
    expect(profileLimits?.content).toContain('not a future execution reservation');
    expect(limitsPlan.stablePrefix.fingerprint).toBe(plan.stablePrefix.fingerprint);

    const executionPlan = new PromptPlanBuilder().build({
      ...input,
      requestPlan: createTestRequestPlan({
        providerId: 'deepseek',
        adapterId: 'openai-responses',
        catalogRevision: 'test',
        routeRevision: 'test',
        selectedModelId: 'deepseek-v4',
        effectiveModelId: 'deepseek-v4',
        appliedBindingIds: [],
        route: { protocol: 'OpenAIResponses', baseUrl: 'https://example.test', source: 'catalog' },
        headers: {},
        bodyPatch: {},
        contextBudgetTokens: 1000,
        contextMode: 'normal',
        contextWindowTokens: 1000,
        activeTierId: 'default',
        fastMode: false,
        reasoningWire: {
          selection: 'low',
          control: {
            kind: 'levels',
            supportsOff: true,
            levels: ['low', 'high'],
            defaultSelection: 'high',
            wireProfile: { kind: 'openai-responses', on: 'high', levels: { low: 'low', high: 'high' } },
          },
        },
      }),
    });
    expect(executionPlan.systemPrompt).toContain('Resolved reasoning selection: "low"');
    expect(executionPlan.stablePrefix.fingerprint).toBe(plan.stablePrefix.fingerprint);
    expect(executionPlan.segments.find((segment) => segment.id === 'runtime:request-plan')?.kind).toBe('runtime-fact');

    const offeredPlan = new PromptPlanBuilder().build({
      ...input,
      approvedExecutionOffer: {
        offerId: '5f0c1f8e-3a2b-4c6d-9e7f-0a1b2c3d4e5f',
        sourceAgentId: 'reviewer',
        targetAgentId: 'ask',
        plan: { uri: 'session://plans/plan-approved.md', hash: 'a'.repeat(64) },
        requiredSkillIds: ['inspect'],
        label: 'Execute with Ask',
        prompt: 'Execute the approved plan.',
        approvedAt: 1,
      },
    });
    const offerFact = offeredPlan.segments.find((segment) => segment.id === 'runtime:approved-execution-offer');
    expect(plan.segments.some((segment) => segment.id === 'runtime:approved-execution-offer')).toBe(false);
    expect(offerFact).toMatchObject({ kind: 'runtime-fact', scope: 'runtime', stability: 'volatile' });
    expect(offerFact?.content).toContain('Plan review is complete.');
    expect(offerFact?.content).toContain('Plan approved at (Unix epoch milliseconds): 1');
    expect(offerFact?.content).toContain('1970-01-01T00:00:00.001Z');
    expect(offerFact?.content).toContain('do not reset it or renew a plan budget');
    expect(offerFact?.content).toContain('session://plans/plan-approved.md');
    expect(offerFact?.content).toContain('After a derived context checkpoint is installed');
    expect(offerFact?.content).toContain('summary omitting a step does not establish that it was completed');
    expect(offerFact?.content).toContain('grants no tools, permissions, or device access');
    expect(offeredPlan.stablePrefix.fingerprint).toBe(plan.stablePrefix.fingerprint);
    expect(offeredPlan.segments.find((segment) => segment.id === 'runtime:tools')?.content).toBe(
      plan.segments.find((segment) => segment.id === 'runtime:tools')?.content,
    );
  });

  it('describes Ask Tasks as read-only and tool_search no-match as authoritative', async () => {
    const { PromptPlanBuilder } = await import('./PromptPlanBuilder');
    const profile = {
      id: 'ask',
      fileName: 'ask.agent.md',
      filePath: 'C:/User/.rdc-agent/agents/ask.agent.md',
      name: 'Ask',
      description: 'Read-only answers',
      argumentHint: '',
      target: 'rdc-agent',
      icon: 'message-orbit',
      accent: '#38c6f4',
      disableModelInvocation: false,
      userInvocable: true,
      tools: ['task_list', 'task_get', 'tool_search'],
      skills: [],
      mcpServers: [],
      agents: [],
      handoffs: [],
      metadata: {},
      instructions: 'Answer from current evidence.',
      builtin: false,
      enabled: true,
    } satisfies AgentManifestDefinition;
    const plan = new PromptPlanBuilder().build({
      profile,
      scopedInstructions: { sources: [], totalBytes: 0, diagnostics: [] },
      preloadedSkills: [],
      skillCatalog: [],
      tools: ['task_list', 'task_get', 'tool_search'],
      workDir: 'D:/Project',
      routeCapability: {
        providerId: 'deepseek',
        modelId: 'deepseek-v4',
        toolCallingMode: 'native-structured',
        reasoningVisibility: 'none',
        reasoningDelivery: 'stream-full',
        reasoningContract: {
          semantic: 'raw',
          source: 'deepseek-reasoning-content',
          displayLabel: 'Raw reasoning',
          carrier: 'reasoning-content',
          artifactFormat: 'deepseek.reasoning-content',
          artifactVersion: 'v1',
          compatibilityGroup: 'test',
          continuation: 'exact-execution',
        },
        supportsStreaming: true,
        supportsToolResults: true,
        toolCallingEvidence: 'supported',
        toolCallingUnverified: false,
        visionInputMode: 'disabled',
        structuredOutputMode: 'native',
      },
      permissionConstraints: {
        readableRoots: [],
        writableRoots: [],
        allowedCommandPrefixes: [],
        deniedCommandPrefixes: [],
      },
      currentDate: '2026-08-01',
      timeZone: 'Asia/Shanghai',
    });
    expect(plan.systemPrompt).toContain('Tasks are read-only in this turn.');
    expect(plan.systemPrompt).toContain('effective tools include task mutations');
    expect(plan.systemPrompt).not.toContain('Ask is intentionally read-only');
    expect(plan.systemPrompt).not.toContain('Use Plan or Edit');
    expect(plan.systemPrompt).toContain('cannot reveal or activate tools denied');
    expect(plan.systemPrompt).toContain('must not be repeated');
  });

  it.each([false, true])('describes task execution ownership with effective subagent=%s', async (includeSubagent) => {
    const { PromptPlanBuilder } = await import('./PromptPlanBuilder');
    const profile = {
      id: 'edit',
      fileName: 'edit.agent.md',
      filePath: 'C:/User/.rdc-agent/agents/edit.agent.md',
      name: 'Edit',
      description: 'Edit files',
      argumentHint: '',
      target: 'rdc-agent',
      icon: 'pencil-edit',
      accent: '#38c6f4',
      disableModelInvocation: false,
      userInvocable: true,
      tools: ['task_create', 'task_update', 'task_stop'],
      skills: [],
      mcpServers: [],
      agents: [],
      handoffs: [],
      metadata: {},
      instructions: 'Execute.',
      builtin: false,
      enabled: true,
    } satisfies AgentManifestDefinition;
    const plan = new PromptPlanBuilder().build({
      profile,
      scopedInstructions: { sources: [], totalBytes: 0, diagnostics: [] },
      preloadedSkills: [],
      skillCatalog: [],
      tools: ['task_create', 'task_update', 'task_stop', ...(includeSubagent ? ['subagent'] : [])],
      workDir: 'D:/Project',
      routeCapability: {
        providerId: 'deepseek',
        modelId: 'deepseek-v4',
        toolCallingMode: 'native-structured',
        reasoningVisibility: 'none',
        reasoningDelivery: 'stream-full',
        reasoningContract: {
          semantic: 'raw',
          source: 'deepseek-reasoning-content',
          displayLabel: 'Raw reasoning',
          carrier: 'reasoning-content',
          artifactFormat: 'deepseek.reasoning-content',
          artifactVersion: 'v1',
          compatibilityGroup: 'test',
          continuation: 'exact-execution',
        },
        supportsStreaming: true,
        supportsToolResults: true,
        toolCallingEvidence: 'supported',
        toolCallingUnverified: false,
        visionInputMode: 'disabled',
        structuredOutputMode: 'native',
      },
      permissionConstraints: {
        readableRoots: [],
        writableRoots: [],
        allowedCommandPrefixes: [],
        deniedCommandPrefixes: [],
      },
      currentDate: '2026-08-01',
      timeZone: 'Asia/Shanghai',
    });
    expect(plan.systemPrompt).toContain('Tasks are writable in this turn.');
    expect(plan.systemPrompt).toContain('Create the full multi-step list in one task_create call.');
    expect(plan.systemPrompt).toContain('use the returned IDs with task_update(addBlockedBy)');
    expect(plan.systemPrompt).toContain('independentOfTaskIds');
    expect(plan.systemPrompt).toContain('Creation leaves Tasks pending.');
    expect(plan.systemPrompt).toContain('task_update(taskId, status=in_progress)');
    expect(plan.systemPrompt).toContain('task_update(taskId, result)');
    expect(plan.systemPrompt).toContain('Set executionRequirements.requiredSkillIds only when');
    expect(plan.systemPrompt).toContain('use its number (#3 in tool output is Task 3)');
    expect(plan.systemPrompt).not.toContain('mark exactly one task in_progress');
    expect(plan.systemPrompt.includes('pass taskId to subagent in wait or background mode')).toBe(includeSubagent);
    expect(plan.systemPrompt).not.toContain('Tasks are read-only in this turn.');
  });

  it('projects no effective Tasks tools when the selected route cannot execute structured tools', async () => {
    const { PromptPlanBuilder } = await import('./PromptPlanBuilder');
    const profile = {
      id: 'plan',
      fileName: 'plan.agent.md',
      filePath: 'C:/User/.rdc-agent/agents/plan.agent.md',
      name: 'Plan',
      description: 'Plan work',
      argumentHint: '',
      target: 'rdc-agent',
      icon: 'route-plan',
      accent: '#8d8bff',
      disableModelInvocation: false,
      userInvocable: true,
      tools: ['task_create', 'task_update', 'task_list'],
      skills: [],
      mcpServers: [],
      agents: [],
      handoffs: [],
      metadata: {},
      instructions: 'Plan from evidence.',
      builtin: false,
      enabled: true,
    } satisfies AgentManifestDefinition;
    const plan = new PromptPlanBuilder().build({
      profile,
      scopedInstructions: { sources: [], totalBytes: 0, diagnostics: [] },
      preloadedSkills: [],
      skillCatalog: [],
      tools: ['task_create', 'task_update', 'task_list', 'tool_search'],
      workDir: 'D:/Project',
      routeCapability: {
        providerId: 'cline-pass',
        modelId: 'glm-5.2',
        toolCallingMode: 'text-only',
        reasoningVisibility: 'none',
        reasoningDelivery: 'none',
        reasoningContract: {
          semantic: 'none',
          source: 'none',
          displayLabel: 'None',
          carrier: 'none',
          artifactFormat: 'none',
          artifactVersion: 'v1',
          compatibilityGroup: 'test',
          continuation: 'none',
        },
        supportsStreaming: true,
        supportsToolResults: false,
        toolCallingEvidence: 'unknown',
        toolCallingUnverified: false,
        visionInputMode: 'disabled',
        structuredOutputMode: 'prompt-fallback',
      },
      permissionConstraints: {
        readableRoots: [],
        writableRoots: [],
        allowedCommandPrefixes: [],
        deniedCommandPrefixes: [],
      },
      currentDate: '2026-08-01',
      timeZone: 'Asia/Shanghai',
    });

    expect(plan.systemPrompt).toContain('No runtime tools are available for this turn.');
    expect(plan.systemPrompt).toContain('No Tasks tools are available in this turn.');
    expect(plan.systemPrompt).toContain('Do not imitate tool calls in text.');
    expect(plan.systemPrompt).not.toContain('- task_create');
    expect(plan.systemPrompt).not.toContain('Tasks are writable in this turn.');
  });

  it('includes the skill catalog for large and small windows when non-empty', async () => {
    const { PromptPlanBuilder } = await import('./PromptPlanBuilder');
    const baseProfile = {
      id: 'ask',
      fileName: 'ask.agent.md',
      filePath: 'C:/User/.rdc-agent/agents/ask.agent.md',
      name: 'Ask',
      description: 'Read-only answers',
      argumentHint: '',
      target: 'rdc-agent',
      icon: 'message-orbit',
      accent: '#38c6f4',
      disableModelInvocation: false,
      userInvocable: true,
      tools: ['read_file'],
      skills: [],
      mcpServers: [],
      agents: [],
      handoffs: [],
      metadata: {},
      instructions: 'Answer from current evidence.',
      builtin: false,
      enabled: true,
    } satisfies AgentManifestDefinition;
    const buildWith = (contextWindowTokens?: number) =>
      new PromptPlanBuilder().build({
        profile: baseProfile,
        scopedInstructions: { sources: [], totalBytes: 0, diagnostics: [] },
        preloadedSkills: [],
        skillCatalog: [
          {
            id: 'debug',
            name: 'debug',
            description: 'Debug workflows',
            allowedTools: [],
            scope: 'builtin',
            sourcePath: 'skill://debug',
            sourceHash: 'h',
            effectiveStatus: 'effective',
          },
        ],
        tools: ['read_file'],
        workDir: 'D:/Project',
        routeCapability: {
          providerId: 'deepseek',
          modelId: 'deepseek-v4',
          toolCallingMode: 'native-structured',
          reasoningVisibility: 'none',
          reasoningDelivery: 'stream-full',
          reasoningContract: {
            semantic: 'raw',
            source: 'deepseek-reasoning-content',
            displayLabel: 'Raw reasoning',
            carrier: 'reasoning-content',
            artifactFormat: 'deepseek.reasoning-content',
            artifactVersion: 'v1',
            compatibilityGroup: 'test',
            continuation: 'exact-execution',
          },
          supportsStreaming: true,
          supportsToolResults: true,
          toolCallingEvidence: 'supported',
          toolCallingUnverified: false,
          visionInputMode: 'disabled',
          structuredOutputMode: 'native',
        },
        permissionConstraints: {
          readableRoots: [],
          writableRoots: [],
          allowedCommandPrefixes: [],
          deniedCommandPrefixes: [],
        },
        currentDate: '2026-07-11',
        timeZone: 'Asia/Shanghai',
        ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
      });

    expect(buildWith(200_000).segments.some((segment) => segment.kind === 'skill-catalog')).toBe(true);
    expect(buildWith(32_000).segments.some((segment) => segment.kind === 'skill-catalog')).toBe(true);
    expect(buildWith(32_000).systemPrompt).toContain('# Available Skills');
  });
});
