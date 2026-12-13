import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import { createNoneReasoningContract } from '@shared/provider-catalog/providerContracts';
import { compileFixturePolicy } from '../testing/policyFixture';
import { delegableProfileIds } from './orchestration/delegableProfiles';
import {
  activeToolNamesForPlan,
  buildEffectiveRuntimePlan,
  rebuildEffectiveRuntimePlan,
  policyFingerprintOf,
} from './EffectiveRuntimePlan';

const routeCapability = {
  providerId: 'p',
  modelId: 'm',
  toolCallingMode: 'native-structured' as const,
  reasoningVisibility: 'none' as const,
  reasoningDelivery: 'none' as const,
  reasoningContract: createNoneReasoningContract('test'),
  supportsStreaming: true,
  supportsToolResults: true,
  toolCallingEvidence: 'supported' as const,
  toolCallingUnverified: false,
  visionInputMode: 'disabled' as const,
  structuredOutputMode: 'native' as const,
};

const basePermission = {
  mode: 'default' as const,
  readableRoots: [] as string[],
  writableRoots: [] as string[],
  allowedCommandPrefixes: [] as string[],
  deniedCommandPrefixes: [] as string[],
};

describe('EffectiveRuntimePlan', () => {
  it('rebuilds only the RDC identity and prompt while preserving frozen authority', () => {
    const original = buildEffectiveRuntimePlan({
      agentId: 'general',
      projectRootPath: 'D:/Project',
      projectId: 'p',
      profile: {
        skills: ['inspect'],
        maxTurns: 17,
        agents: ['verifier'],
        handoffs: [{ agent: 'general', label: 'Execute', prompt: 'Go', requiredSkillIds: ['inspect'] }],
      },
      toolAllowlist: ['read_file', 'rdc_probe'],
      permissionConstraints: basePermission,
      routeCapability,
      requestPlan: { executionIdentity: { fingerprint: 'request' } },
      promptPlan: { systemPrompt: 'frozen prompt' },
      policy: compileFixturePolicy({ limits: { maxTurns: 20 } }),
      rdcBindingFingerprint: 'old-rdc',
      skillIntersection: ['read_file'],
      visibleToolNames: ['read_file'],
      activatedDeferredTools: ['investigation_read'],
      mcpDescriptorHash: 'mcp',
      attachmentManifestFingerprint: 'attachments',
    });
    const same = rebuildEffectiveRuntimePlan(original, { rdcBindingFingerprint: 'old-rdc' });
    expect(same.fingerprint).toBe(original.fingerprint);
    const next = rebuildEffectiveRuntimePlan(original, { rdcBindingFingerprint: 'new-rdc' });
    expect(next.fingerprint).not.toBe(original.fingerprint);
    expect(next.planId).not.toBe(original.planId);
    expect(next).toMatchObject({
      profileSkills: original.profileSkills,
      profileMaxTurns: 17,
      profileDelegates: original.profileDelegates,
      permissionConstraints: original.permissionConstraints,
      policyFingerprint: original.policyFingerprint,
      toolAllowlist: original.toolAllowlist,
      skillIntersection: original.skillIntersection,
      requestPlanFingerprint: original.requestPlanFingerprint,
      promptPlanFingerprint: original.promptPlanFingerprint,
      rdcBindingFingerprint: 'new-rdc',
    });
    expect(original.rdcBindingFingerprint).toBe('old-rdc');
  });
  it('freezes required deliverables only for an investigation contract and keeps them across an RDC rebuild', () => {
    const build = (completionContract: 'investigation-report' | 'final-answer') =>
      buildEffectiveRuntimePlan({
        agentId: 'analyzer',
        projectRootPath: null,
        profile: { skills: [], completionContract },
        investigationMission: 'analyzer',
        requiredDeliverables: ['visual_report'],
        toolAllowlist: [],
        permissionConstraints: basePermission,
        routeCapability,
        policy: compileFixturePolicy({}),
        requestPlan: { executionIdentity: { fingerprint: 'exec' } },
        promptPlan: { systemPrompt: 'system' },
      });
    const mission = build('investigation-report');
    expect(mission.investigationDeliverables).toEqual(['visual_report']);
    expect(rebuildEffectiveRuntimePlan(mission, { rdcBindingFingerprint: 'rdc' }).investigationDeliverables).toEqual([
      'visual_report',
    ]);
    expect(build('final-answer').investigationDeliverables).toEqual([]);
  });
  it('freezes declaration translations independently of later profile edits', () => {
    const translations = { 'zh-CN': '执行计划' };
    const plan = buildEffectiveRuntimePlan({
      agentId: 'general',
      projectRootPath: null,
      profile: {
        skills: [],
        handoffs: [{ agent: 'custom', label: 'Implement Plan', prompt: 'Go', labelTranslations: translations }],
      },
      toolAllowlist: [],
      permissionConstraints: basePermission,
      routeCapability,
      policy: compileFixturePolicy({}),
      requestPlan: { executionIdentity: { fingerprint: 'exec' } },
      promptPlan: { systemPrompt: 'system' },
    });
    translations['zh-CN'] = 'Changed';
    expect(plan.profileHandoffs[0]).toMatchObject({
      label: 'Implement Plan',
      labelTranslations: { 'zh-CN': '执行计划' },
    });
    expect(Object.isFrozen(plan.profileHandoffs[0].labelTranslations)).toBe(true);
  });
  it('freezes permission/policy/tool allowlist under a stable fingerprint', () => {
    const policy = compileFixturePolicy({ deniedTools: ['shell'], limits: { maxTurns: 7 } });
    const plan = buildEffectiveRuntimePlan({
      agentId: 'ask',
      projectRootPath: 'D:/Project',
      projectId: 'proj-1',
      profile: { skills: ['inspect'] },
      toolAllowlist: ['read_file', 'shell'],
      permissionConstraints: basePermission,
      routeCapability,
      requestPlan: { executionIdentity: { fingerprint: 'exec-fp' } },
      promptPlan: { systemPrompt: 'system' },
      policy,
      skillIntersection: ['read_file'],
      visibleToolNames: ['read_file'],
      activatedDeferredTools: new Set(['mcp__x__y']),
      mcpDescriptorHash: 'mcp-hash-1',
    });

    expect(plan.planId).toMatch(/^plan_/);
    expect(plan.fingerprint).toHaveLength(24);
    expect(plan.policy.deniedTools).toContain('shell');
    expect(plan.profileSkills).toEqual(['inspect']);
    expect(plan.skillIntersection).toEqual(['read_file']);
    expect(plan.visibleToolNames).toEqual(['read_file']);
    expect(plan.activatedDeferredTools).toEqual(['mcp__x__y']);
    expect(plan.mcpDescriptorHash).toBe('mcp-hash-1');
    expect(plan.policyFingerprint).toBe(policyFingerprintOf(policy));
    expect(plan.requestPlanFingerprint).toBe('exec-fp');

    const again = buildEffectiveRuntimePlan({
      agentId: 'ask',
      projectRootPath: 'D:/Project',
      projectId: 'proj-1',
      profile: { skills: ['inspect'] },
      toolAllowlist: ['read_file', 'shell'],
      permissionConstraints: basePermission,
      routeCapability: plan.routeCapability,
      requestPlan: { executionIdentity: { fingerprint: 'exec-fp' } },
      promptPlan: { systemPrompt: 'system' },
      policy,
      skillIntersection: ['read_file'],
      visibleToolNames: ['read_file'],
      activatedDeferredTools: ['mcp__x__y'],
      mcpDescriptorHash: 'mcp-hash-1',
    });
    expect(again.fingerprint).toBe(plan.fingerprint);
    expect(again.planId).not.toBe(plan.planId);
    expect(again.policyFingerprint).toBe(plan.policyFingerprint);
    expect(createHash('sha256').update(plan.fingerprint).digest('hex')).toHaveLength(64);
  });

  it('keeps the same planId/fingerprint for Prompt and Executor within one turn', () => {
    const policy = compileFixturePolicy({ deniedTools: [], limits: { maxTurns: 3 } });
    const plan = buildEffectiveRuntimePlan({
      agentId: 'debugger',
      projectRootPath: 'D:/Project',
      projectId: 'proj-2',
      profile: { skills: ['capture'] },
      toolAllowlist: ['read_file', 'grep'],
      permissionConstraints: basePermission,
      routeCapability,
      requestPlan: { executionIdentity: { fingerprint: 'turn-exec' } },
      promptPlan: { systemPrompt: 'frozen-system' },
      policy,
      skillIntersection: null,
      visibleToolNames: ['read_file', 'grep'],
      activatedDeferredTools: [],
      mcpDescriptorHash: null,
    });

    // Prompt path and Executor path share the same frozen object identity fields.
    const promptView = {
      planId: plan.planId,
      fingerprint: plan.fingerprint,
      promptPlanFingerprint: plan.promptPlanFingerprint,
      permissionConstraints: plan.permissionConstraints,
      profileSkills: plan.profileSkills,
      toolAllowlist: plan.toolAllowlist,
    };
    const executorView = {
      planId: plan.planId,
      fingerprint: plan.fingerprint,
      policyFingerprint: plan.policyFingerprint,
      permissionConstraints: plan.permissionConstraints,
      skillIntersection: plan.skillIntersection,
      toolAllowlist: plan.toolAllowlist,
    };
    expect(promptView.planId).toBe(executorView.planId);
    expect(promptView.fingerprint).toBe(executorView.fingerprint);
    expect(promptView.permissionConstraints).toEqual(executorView.permissionConstraints);
    expect(promptView.toolAllowlist).toEqual(executorView.toolAllowlist);
  });

  it('does not change frozen plan content when settings inputs would have drifted', () => {
    const policy = compileFixturePolicy({ deniedTools: ['shell'], limits: { maxTurns: 5 } });
    const plan = buildEffectiveRuntimePlan({
      agentId: 'ask',
      projectRootPath: 'D:/Project',
      profile: { skills: ['inspect'] },
      toolAllowlist: ['read_file'],
      permissionConstraints: {
        ...basePermission,

        readableRoots: ['D:/Project'],
      },
      routeCapability,
      requestPlan: { executionIdentity: { fingerprint: 'stable' } },
      promptPlan: { systemPrompt: 'system' },
      policy,
      skillIntersection: ['read_file'],
      visibleToolNames: ['read_file'],
      activatedDeferredTools: new Set<string>(),
      mcpDescriptorHash: null,
    });

    const driftedPermission = {
      ...basePermission,
      mode: 'full-access' as const,
      readableRoots: ['D:/Other'],
    };
    const driftedPolicy = compileFixturePolicy({
      deniedTools: ['read_file', 'shell'],
      limits: { maxTurns: 99 },
    });
    // Rebuild with drifted inputs produces a different fingerprint — proving the
    // original plan object remains the turn authority if callers keep using it.
    const drifted = buildEffectiveRuntimePlan({
      agentId: 'ask',
      projectRootPath: 'D:/Project',
      profile: { skills: ['other'] },
      toolAllowlist: ['shell'],
      permissionConstraints: driftedPermission,
      routeCapability,
      requestPlan: { executionIdentity: { fingerprint: 'stable' } },
      promptPlan: { systemPrompt: 'system' },
      policy: driftedPolicy,
      skillIntersection: null,
      visibleToolNames: ['shell'],
      activatedDeferredTools: [],
      mcpDescriptorHash: 'changed',
    });

    expect(plan.permissionConstraints).not.toHaveProperty('mode');
    expect(plan.permissionConstraints.readableRoots).toEqual(['D:/Project']);
    expect(plan.profileSkills).toEqual(['inspect']);
    expect(plan.toolAllowlist).toEqual(['read_file']);
    expect(plan.skillIntersection).toEqual(['read_file']);
    expect(plan.policy.deniedTools).toContain('shell');
    expect(plan.policy.deniedTools).not.toContain('read_file');
    expect(drifted.fingerprint).not.toBe(plan.fingerprint);
    expect(drifted.policyFingerprint).not.toBe(plan.policyFingerprint);
  });

  it('freezes knowledgeReadRoots into the fingerprint only for a turn with Knowledge tools', () => {
    const policy = compileFixturePolicy({ deniedTools: [], limits: { maxTurns: 3 } });
    const shared = {
      agentId: 'ask',
      projectRootPath: 'D:/Project',
      profile: { skills: [] as string[] },
      toolAllowlist: ['read_file', 'knowledge_read'],
      permissionConstraints: basePermission,
      routeCapability,
      requestPlan: { executionIdentity: { fingerprint: 'kn-fp' } },
      promptPlan: { systemPrompt: 'system' },
      policy,
      skillIntersection: ['read_file'] as const,
      visibleToolNames: ['read_file'] as const,
      activatedDeferredTools: [] as string[],
      mcpDescriptorHash: null,
    };
    const empty = buildEffectiveRuntimePlan(shared);
    const withRoots = buildEffectiveRuntimePlan({
      ...shared,
      knowledgeReadRoots: ['D:/Users/me/.rdc-agent/knowledge', 'D:/Project/.rdc-agent/knowledge'],
    });
    const again = buildEffectiveRuntimePlan({
      ...shared,
      knowledgeReadRoots: ['D:/Users/me/.rdc-agent/knowledge', 'D:/Project/.rdc-agent/knowledge'],
    });
    // A profile without Knowledge tools delegates retrieval; its file reads get no knowledge roots.
    const withoutKnowledge = buildEffectiveRuntimePlan({
      ...shared,
      toolAllowlist: ['read_file'],
      knowledgeReadRoots: ['D:/Users/me/.rdc-agent/knowledge'],
    });

    expect(empty.knowledgeReadRoots).toEqual([]);
    expect(withRoots.knowledgeReadRoots).toEqual([
      'D:/Users/me/.rdc-agent/knowledge',
      'D:/Project/.rdc-agent/knowledge',
    ]);
    expect(withRoots.permissionConstraints.readableRoots).toEqual([]);
    expect(withRoots.fingerprint).not.toBe(empty.fingerprint);
    expect(again.fingerprint).toBe(withRoots.fingerprint);
    expect(withoutKnowledge.knowledgeReadRoots).toEqual([]);
  });

  it('activeToolNamesForPlan filters by allowlist and allows all when empty', () => {
    const policy = compileFixturePolicy({ deniedTools: [], limits: { maxTurns: 3 } });
    const plan = buildEffectiveRuntimePlan({
      agentId: 'ask',
      projectRootPath: 'D:/Project',
      profile: { skills: [] },
      toolAllowlist: ['Read_File', 'grep'],
      permissionConstraints: basePermission,
      routeCapability,
      requestPlan: { executionIdentity: { fingerprint: 'x' } },
      promptPlan: { systemPrompt: 'system' },
      policy,
      skillIntersection: null,
      visibleToolNames: ['read_file', 'grep'],
      activatedDeferredTools: [],
      mcpDescriptorHash: null,
    });
    expect(
      activeToolNamesForPlan(
        [
          { name: 'read_file', description: '', parameters: { type: 'object', properties: {} } },
          { name: 'shell', description: '', parameters: { type: 'object', properties: {} } },
        ],
        plan,
      ),
    ).toEqual(['read_file']);

    const openPlan = buildEffectiveRuntimePlan({
      agentId: 'ask',
      projectRootPath: 'D:/Project',
      profile: { skills: [] },
      toolAllowlist: [],
      permissionConstraints: basePermission,
      routeCapability,
      requestPlan: { executionIdentity: { fingerprint: 'y' } },
      promptPlan: { systemPrompt: 'system' },
      policy,
      skillIntersection: null,
      visibleToolNames: [],
      activatedDeferredTools: [],
      mcpDescriptorHash: null,
    });
    expect(
      activeToolNamesForPlan(
        [
          { name: 'a', description: '', parameters: { type: 'object', properties: {} } },
          { name: 'b', description: '', parameters: { type: 'object', properties: {} } },
        ],
        openPlan,
      ),
    ).toEqual(['a', 'b']);
  });

  it('freezes min(user, policy) compaction percent into the fingerprint', () => {
    const tightened = compileFixturePolicy({ limits: { contextCompactionPercent: 70 } });
    const unlimited = compileFixturePolicy({ limits: {} });
    const shared = {
      agentId: 'ask',
      projectRootPath: 'D:/Project',
      projectId: 'proj-1',
      profile: { skills: ['inspect'] },
      toolAllowlist: ['read_file'],
      permissionConstraints: basePermission,
      routeCapability,
      requestPlan: { executionIdentity: { fingerprint: 'exec-fp' } },
      promptPlan: { systemPrompt: 'system' },
      skillIntersection: ['read_file'] as const,
      visibleToolNames: ['read_file'] as const,
      activatedDeferredTools: [] as string[],
      mcpDescriptorHash: 'mcp-hash-1',
    };

    const plan = buildEffectiveRuntimePlan({
      ...shared,
      policy: tightened,
      compactionThresholdPercent: 80,
    });
    const unlimitedPlan = buildEffectiveRuntimePlan({
      ...shared,
      policy: unlimited,
      compactionThresholdPercent: 80,
    });

    expect(plan.contextCompactionPercent).toBe(70);
    expect(unlimitedPlan.contextCompactionPercent).toBe(80);
    expect(plan.fingerprint).not.toBe(unlimitedPlan.fingerprint);
    expect(policyFingerprintOf(tightened)).not.toBe(policyFingerprintOf(unlimited));
  });

  it('strips Mission-forbidden tools from a frozen debugger plan even if the input allowlist is dirty', () => {
    const policy = compileFixturePolicy({ deniedTools: [], limits: { maxTurns: 3 } });
    const plan = buildEffectiveRuntimePlan({
      agentId: 'debugger',
      projectRootPath: 'D:/Project',
      profile: { skills: [], accessCeiling: 'read-only' },
      toolAllowlist: ['read_file', 'shell', 'code_interpreter', 'output_register', 'rdc_probe', 'task_create'],
      permissionConstraints: basePermission,
      routeCapability,
      requestPlan: { executionIdentity: { fingerprint: 'mission' } },
      promptPlan: { systemPrompt: 'system' },
      policy,
      skillIntersection: ['read_file', 'shell', 'rdc_probe'],
      visibleToolNames: ['read_file', 'shell', 'output_register', 'rdc_probe'],
      activatedDeferredTools: [],
      mcpDescriptorHash: null,
    });
    expect(plan.toolAllowlist).toEqual(['read_file', 'rdc_probe', 'task_create']);
    expect(plan.skillIntersection).toEqual(['read_file', 'rdc_probe']);
    expect(plan.visibleToolNames).toEqual(['read_file', 'rdc_probe']);
    expect(plan.toolAllowlist).not.toContain('shell');
    expect(plan.toolAllowlist).not.toContain('output_register');
  });

  it('strips RDC lease tools from an offline child plan', () => {
    const policy = compileFixturePolicy({ deniedTools: [], limits: { maxTurns: 3 } });
    const plan = buildEffectiveRuntimePlan({
      agentId: 'general',
      projectRootPath: 'D:/Project',
      profile: { skills: [] },
      toolAllowlist: ['read_file', 'runtime_context', 'rdc_probe', 'rdc', 'shell'],
      permissionConstraints: basePermission,
      routeCapability,
      requestPlan: { executionIdentity: { fingerprint: 'offline' } },
      promptPlan: { systemPrompt: 'system' },
      policy,
      skillIntersection: ['read_file', 'runtime_context'],
      visibleToolNames: ['read_file', 'runtime_context', 'shell'],
      activatedDeferredTools: [],
      mcpDescriptorHash: null,
      excludeRdcLeaseTools: true,
    });
    expect(plan.excludeRdcLeaseTools).toBe(true);
    expect(plan.toolAllowlist).toEqual(['read_file', 'runtime_context', 'shell']);
    expect(plan.skillIntersection).toEqual(['read_file', 'runtime_context']);
    expect(plan.visibleToolNames).toEqual(['read_file', 'runtime_context', 'shell']);
    expect(
      activeToolNamesForPlan(
        [
          { name: 'runtime_context', description: '', parameters: { type: 'object', properties: {} } },
          { name: 'shell', description: '', parameters: { type: 'object', properties: {} } },
        ],
        plan,
      ),
    ).toEqual(['runtime_context', 'shell']);
  });

  it('excludes new delegation from every frozen tool view at the depth limit', () => {
    const policy = compileFixturePolicy({ limits: { maxChildDepth: 1 } });
    const base = {
      agentId: 'general',
      projectRootPath: 'D:/Project',
      profile: { skills: [] },
      toolAllowlist: ['read_file', 'subagent'],
      permissionConstraints: basePermission,
      routeCapability,
      requestPlan: { executionIdentity: { fingerprint: 'depth' } },
      promptPlan: { systemPrompt: 'system' },
      policy,
      skillIntersection: ['read_file', 'subagent'],
      visibleToolNames: ['read_file', 'subagent'],
      activatedDeferredTools: [] as string[],
      mcpDescriptorHash: null,
    };
    const root = buildEffectiveRuntimePlan(base);
    const child = buildEffectiveRuntimePlan({ ...base, excludeSubagent: true });
    expect(root.toolAllowlist).toContain('subagent');
    expect(child.toolAllowlist).toEqual(['read_file']);
    expect(child.skillIntersection).toEqual(['read_file']);
    expect(child.visibleToolNames).toEqual(['read_file']);
    expect(
      activeToolNamesForPlan(
        [
          { name: 'read_file', description: '', parameters: { type: 'object', properties: {} } },
          { name: 'subagent', description: '', parameters: { type: 'object', properties: {} } },
        ],
        child,
      ),
    ).toEqual(['read_file']);
    expect(child.fingerprint).not.toBe(root.fingerprint);
  });

  it('keeps only declared delegates other agents may invoke: enabled and not disable-model-invocation', () => {
    const delegable = delegableProfileIds([
      { id: 'verifier', enabled: true, disableModelInvocation: false },
      { id: 'reviewer', enabled: true, disableModelInvocation: true },
      { id: 'retired', enabled: false, disableModelInvocation: false },
    ]);
    expect(delegable).toEqual(['verifier']);
    const plan = buildEffectiveRuntimePlan({
      agentId: 'general',
      projectRootPath: 'D:/Project',
      projectId: 'p',
      profile: { skills: [], agents: ['verifier', 'reviewer', 'retired'] },
      delegableProfileIds: delegable,
      toolAllowlist: ['read_file'],
      permissionConstraints: basePermission,
      routeCapability,
      requestPlan: { executionIdentity: { fingerprint: 'request' } },
      promptPlan: { systemPrompt: 'identity' },
      policy: compileFixturePolicy({}),
    } as never);
    expect(plan.profileDelegates).toEqual(['verifier']);
  });
});
