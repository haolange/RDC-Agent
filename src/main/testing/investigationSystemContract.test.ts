import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_AGENT_TOOL_IDS,
  CANONICAL_TOOL_TOKEN_EXPANSIONS,
  expandCanonicalToolToken,
} from '@shared/constants/agentToolTokens';
import { AGENT_WORKBENCH_TOOL_CATALOG } from '@shared/constants/agentWorkbenchCatalog';
import { type ClaimRecord } from '@shared/types/renderdocInvestigation';
import {
  CANONICAL_SKILL_IDS,
  GENERAL_SKILL_IDS,
  isSkillVisibleToProfile,
  MISSION_KNOWLEDGE_COORDINATOR_SKILL_IDS,
} from '@shared/constants/canonicalSkills';
import { INVESTIGATION_KIND_REGISTRY, INVESTIGATION_NAMESPACE } from '../investigation/investigationKindRegistry';
import { parseAgentMarkdownStrict } from '../settings/agent-manifests/agentManifestParse';
import { PromptPlanBuilder } from '../agent-runtime/prompt/PromptPlanBuilder';
import { stopStandardSection } from '../agent-runtime/orchestration/ClosingReviewMaterials';
import { epistemicRank, isCausalOrCounterfactualClaim } from '../investigation/investigationInvariants';
import { InvestigationError } from '../investigation/investigationErrors';
import { createInvestigationTools } from '../investigation/InvestigationTools';
import {
  INVESTIGATION_TXN_COMMIT,
  INVESTIGATION_TXN_DIR,
  INVESTIGATION_TXN_JOURNAL,
} from '../investigation/investigationTxn';
import {
  assertMissionTurnCompletion,
  enforceMissionTurnCompletion,
  isAllowedMissionCompletionStatus,
  MissionCompletionError,
} from '../investigation/missionCompletionContract';
import {
  SESSION_ID,
  baselineWorld,
  createInvestigationHarness,
  derivedStructureClaim,
  evidenceOf,
  exclusiveWorld,
  forceReadyEmptySourceRefs,
  hypothesisClaim,
  observedClaim,
  overwriteInvestigationRecordBody,
  plantInvestigationRecord,
  recordedExperiment,
  reopenInvestigationHarness,
  sampleChallenge,
  sampleCheckpoint,
  sampleReport,
  sampleReportContract,
  seedNote,
  writeDraft,
  writeReadyReport,
} from './investigationTestFixtures';
import { readArtifactPage } from './readArtifactPage';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** The core-contract segments (core prompts and file I/O routing) a profile's assembled PromptPlan carries. */
function assembledCoreContract(
  profile: Parameters<PromptPlanBuilder['build']>[0]['profile'],
  tools: string[],
): { id: string; content: string }[] {
  const plan = new PromptPlanBuilder().build({
    profile,
    scopedInstructions: { sources: [], totalBytes: 0, diagnostics: [] },
    preloadedSkills: [],
    skillCatalog: [],
    tools,
    workDir: repoRoot,
    routeCapability: {
      providerId: 'contract',
      modelId: 'contract',
      toolCallingMode: 'native-structured',
      reasoningVisibility: 'none',
      reasoningDelivery: 'none',
      reasoningContract: {
        semantic: 'raw',
        source: 'deepseek-reasoning-content',
        displayLabel: 'Raw reasoning',
        carrier: 'reasoning-content',
        artifactFormat: 'deepseek.reasoning-content',
        artifactVersion: 'v1',
        compatibilityGroup: 'contract',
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
    currentDate: '2026-12-20',
    timeZone: 'UTC',
  });
  return plan.segments
    .filter((segment) => segment.kind === 'core-contract')
    .map((segment) => ({ id: segment.id, content: segment.content }));
}

function readRepo(relative: string): string {
  return readFileSync(path.join(repoRoot, relative), 'utf8');
}

describe('investigation system contract', () => {
  it('routes Knowledge retrieval, current-material analysis and independent review by responsibility', () => {
    const method = readRepo('resources/agent-runtime/skills/renderdoc-execution/SKILL.md');
    expect(method).toContain('知识检索用 researcher');
    expect(method).toContain('新发现有 Claim 或 Experiment 支撑时 researcher 按 $knowledge-distillation 提炼');
    expect(method).toContain('ask「创建知识候选」带上记录链接与 $knowledge-candidate');
    expect(method).toContain('独立审查用 verifier');
    expect(method).toContain('这三项生命周期动作之外，General 不直接查询或操作回放');
    expect(method).toContain('交给 executor，Capsule 带 `domainExtensions.rdc.requiresLease: true`');
    expect(method).toContain('由绑定的 Verifier Task 独立核验');
    expect(readRepo('resources/agent-runtime/agents/researcher.agent.md')).toContain('  - knowledge-retrieval');
    expect(readRepo('resources/agent-runtime/agents/shader-analyst.agent.md')).toContain('  - shader-ir-analysis');
    expect(readRepo('resources/agent-runtime/agents/verifier.agent.md')).toContain('  - skeptic-review');
  });

  it('lists every delegable internal Agent in the roster with exactly the methods only it preloads', () => {
    const agentsDir = 'resources/agent-runtime/agents';
    const internal = new Map<string, string[]>();
    for (const file of readdirSync(path.join(repoRoot, agentsDir))) {
      const id = file.replace(/\.agent\.md$/, '');
      const parsed = parseAgentMarkdownStrict(readRepo(`${agentsDir}/${file}`), file, id, 't', true);
      if (!parsed.ok) throw new Error(`${file}: ${parsed.reason}`);
      const definition = parsed.definition;
      if (!definition.userInvocable && !definition.disableModelInvocation) internal.set(id, definition.skills ?? []);
    }
    // A method two internal Agents preload (record-writing discipline) cannot route a step, so the roster omits it.
    const carriers = new Map<string, number>();
    for (const skills of internal.values())
      for (const skill of skills) carriers.set(skill, (carriers.get(skill) ?? 0) + 1);
    const roster = new Map<string, string[]>();
    for (const line of readRepo('resources/agent-runtime/skills/investigation-roles/SKILL.md').split('\n')) {
      const cells = line.split('|').map((cell) => cell.trim());
      if (cells.length > 3 && cells[2]?.includes('$')) {
        roster.set(
          cells[1] ?? '',
          [...(cells[2] ?? '').matchAll(/\$([a-z0-9-]+)/g)].map((match) => match[1] ?? ''),
        );
      }
    }
    expect([...roster.keys()].sort()).toEqual([...internal.keys()].sort());
    for (const [id, skills] of internal) {
      expect(roster.get(id), id).toEqual(skills.filter((skill) => carriers.get(skill) === 1));
    }
  });

  it('names in each preloaded method and Agent body only tools and record kinds its readers have', () => {
    const agentsDir = 'resources/agent-runtime/agents';
    const profiles = new Map<
      string,
      {
        names: string[];
        tools: Set<string>;
        writes: Set<string> | null;
        skills: string[];
        body: string;
        coreContract: { id: string; content: string }[];
      }
    >();
    for (const file of readdirSync(path.join(repoRoot, agentsDir))) {
      const id = file.replace(/\.agent\.md$/, '');
      const text = readRepo(`${agentsDir}/${file}`);
      const parsed = parseAgentMarkdownStrict(text, file, id, 't', true);
      if (!parsed.ok) throw new Error(`${file}: ${parsed.reason}`);
      const definition = parsed.definition;
      const profileTools = [...new Set((definition.tools ?? []).flatMap(expandCanonicalToolToken))];
      profiles.set(id, {
        names: [id, definition.name].map((name) => name.toLowerCase()),
        tools: new Set(profileTools),
        writes: definition.investigationWrites ? new Set(definition.investigationWrites) : null,
        skills: definition.skills ?? [],
        body: text.replace(/^---[\s\S]*?\n---\n/, ''),
        coreContract: assembledCoreContract(definition, profileTools),
      });
    }
    const tools = new Set<string>([...BUILTIN_AGENT_TOOL_IDS, ...[...profiles.values()].flatMap((p) => [...p.tools])]);
    const kinds = new Set<string>(INVESTIGATION_KIND_REGISTRY.map((entry) => entry.kind));
    // A line may hand a step to another Agent by naming it; that Agent must have what the step needs.
    const namedHolder = (line: string, has: (profile: NonNullable<ReturnType<typeof profiles.get>>) => boolean) =>
      [...profiles.values()].some(
        (profile) => profile.names.some((name) => line.toLowerCase().includes(name)) && has(profile),
      );
    const violations: string[] = [];
    const check = (source: string, readerId: string, text: string) => {
      const reader = profiles.get(readerId)!;
      for (const line of text.split('\n')) {
        for (const [, token] of line.matchAll(/`([a-z_]+)`/g)) {
          if (!token) continue;
          if (tools.has(token) && !reader.tools.has(token) && !namedHolder(line, (p) => p.tools.has(token)))
            violations.push(`${source} (read by ${readerId}) names tool ${token}`);
          const writes = /写|write/i.test(line);
          if (
            writes &&
            kinds.has(token) &&
            reader.writes &&
            !reader.writes.has(token) &&
            !namedHolder(line, (p) => p.writes === null || p.writes.has(token))
          )
            violations.push(`${source} (read by ${readerId}) writes ${token}`);
        }
      }
    };
    for (const [id, profile] of profiles) {
      check(`${id}.agent.md`, id, profile.body);
      for (const skill of profile.skills)
        check(`${skill}/SKILL.md`, id, readRepo(`resources/agent-runtime/skills/${skill}/SKILL.md`));
      // Core prompts and the file I/O routing reach every Agent as assembled; they name a tool, quoted or bare, only
      // when this Agent has it.
      for (const segment of profile.coreContract)
        for (const tool of BUILTIN_AGENT_TOOL_IDS)
          if (!profile.tools.has(tool) && new RegExp(`(?<![A-Za-z0-9_])${tool}(?![A-Za-z0-9_])`).test(segment.content))
            violations.push(`${segment.id} (read by ${id}) names tool ${tool}`);
    }
    expect(violations).toEqual([]);
    expect(profiles.get('general')!.coreContract.map((segment) => segment.id)).toContain('core:file-tool-routing');
    expect(profiles.get('verifier')!.coreContract.map((segment) => segment.id)).not.toContain('core:file-tool-routing');
  });

  it('stops a conclusion once no remaining check can overturn it, and leaves the conclusion to General', () => {
    const execution = readRepo('resources/agent-runtime/skills/renderdoc-execution/SKILL.md');
    const stop = stopStandardSection(execution);
    expect(stop).toContain('它的结果能不能否定或改写已写出的结论');
    expect(stop).toContain('尚未检验的其他解释');
    expect(stop).toContain('用户对原因的说法');
    expect(stop).toContain('声明 partial');
    expect(execution).toContain('结论的 Claim 由 General 自己写');
    expect(execution).not.toMatch(/没有可读的输入，才/);
    const roles = readRepo('resources/agent-runtime/skills/investigation-roles/SKILL.md');
    expect(roles).toMatch(/^\| general \|/m);
    expect(roles).toContain('还没有解释被支持、证据又区分不开时');
    const planning = readRepo('resources/agent-runtime/skills/investigation-planning/SKILL.md');
    expect(planning).toContain('用户对原因的说法是一条待检解释');
    expect(planning).toContain('计划不要求逐条查完');
    const review = readRepo('resources/agent-runtime/skills/skeptic-review/SKILL.md');
    expect(review).toContain('不写 Challenge');
    expect(review).toContain('replayState.activeReplacements');
  });

  it('keeps execution quotas with the Harness and plan phase figures as adjustable estimates', () => {
    const method = readRepo('resources/agent-runtime/skills/investigation-planning/SKILL.md');
    expect(method).toContain('已打开 capture 时，提交计划前合并委派 executor 做首批只读观察');
    expect(method).toContain('委派 researcher 按对象和症状查知识库，与首批 executor 只读观察同一条消息并行发出');
    expect(method).toContain('researcher 结束后再提交计划');
    expect(method).toContain('knowledgeRetrieval');
    expect(method).toContain('额度权威在 Harness');
    expect(method).toContain('用户明确规定的限制');
    expect(method).toContain('不自编阶段配额');
    expect(method).toContain('requiredOutputs');
    expect(method).not.toMatch(/requiredTaskIds|taskRevisions|estimatedToolCalls/);
    expect(method).toContain('放宽用户限制须有用户的新指示');
    expect(method).not.toMatch(/阶段账表|分配阶段预算|阶段写成硬限/);
    const orchestrator = readRepo('resources/agent-runtime/skills/execution-orchestrator/SKILL.md');
    expect(orchestrator).not.toMatch(/归入对应阶段/);
  });

  it('investigation.contract.schema.namespace-fields', async () => {
    expect.hasAssertions();
    expect(INVESTIGATION_NAMESPACE).toBe('rdc.investigation');
    const source = readRepo('src/shared/types/renderdocInvestigation.ts');
    expect(source).toMatch(/export (?:interface|type) WorldState/);
    expect(source).toMatch(/export (?:interface|type) EvidenceRecord/);
    expect(source).toMatch(/export (?:interface|type) ClaimRecord[\s\S]*claimId[\s\S]*experimentId/);
    expect(source).toMatch(/export (?:interface|type) ExperimentRecord[\s\S]*experimentId/);
    expect(source).toMatch(/export (?:interface|type) ChallengeRecord[\s\S]*challengeId/);
    expect(source).toMatch(/export (?:interface|type) MissionCheckpoint/);
    expect(source).toMatch(/export (?:interface|type) InvestigationArtifactManifest[\s\S]*artifactId/);
    expect(INVESTIGATION_KIND_REGISTRY.map((entry) => entry.kind)).toEqual([
      'world_state',
      'evidence',
      'evidence_pack',
      'claim',
      'claim_set',
      'experiment',
      'challenge',
      'checkpoint',
      'report',
      'visual_report',
      'knowledge_proposal',
    ]);
    const { service } = createInvestigationHarness();
    const written = await writeDraft(service, 'world_state', baselineWorld());
    expect(written.manifest.recordType).toBe('WorldState');
    expect(written.record).toMatchObject({ worldStateId: 'ws-baseline' });
    await expect(async () => await writeDraft(service, 'not_a_kind', { worldStateId: 'x' })).rejects.toThrow(
      InvestigationError,
    );
    const tools = createInvestigationTools(SESSION_ID, { service });
    expect(tools.map((tool) => tool.name)).toEqual([
      'investigation_schema',
      'investigation_read',
      'investigation_write',
      'investigation_list',
    ]);
    expect(CANONICAL_TOOL_TOKEN_EXPANSIONS.investigation).toEqual([
      'investigation_schema',
      'investigation_read',
      'investigation_write',
      'investigation_list',
    ]);
    const workbench = new Set(AGENT_WORKBENCH_TOOL_CATALOG.map((tool) => tool.id));
    for (const id of CANONICAL_TOOL_TOKEN_EXPANSIONS.investigation) {
      expect(BUILTIN_AGENT_TOOL_IDS.includes(id as (typeof BUILTIN_AGENT_TOOL_IDS)[number])).toBe(true);
      expect(workbench.has(id)).toBe(true);
    }
  });

  it('investigation.contract.ready.source-hash-schema', async () => {
    expect.hasAssertions();
    const { service } = createInvestigationHarness();
    const source = await writeDraft(service, 'world_state', baselineWorld());
    const ready = await service.writeRecord(SESSION_ID, () => ({
      kind: 'world_state',
      mission: 'debugger',
      title: 'Ready baseline',
      summary: 'Ready after source hash',
      record: baselineWorld('ws-ready'),
      sourceRefs: [{ artifactId: source.manifest.artifactId, expectedHash: source.contentHash }],
      status: 'ready',
    }));
    expect(ready.manifest.status).toBe('ready');
    expect(ready.manifest.sourceRefs).toHaveLength(1);
    await expect(
      async () =>
        await service.writeRecord(SESSION_ID, () => ({
          kind: 'world_state',
          mission: 'debugger',
          title: 'No sources',
          summary: 'ready without sourceRefs',
          record: baselineWorld('ws-nosrc'),
          sourceRefs: [],
          status: 'ready',
        })),
    ).rejects.toThrow(/INVESTIGATION_READY_DENIED/);
    await expect(
      async () =>
        await service.writeRecord(SESSION_ID, () => ({
          kind: 'world_state',
          mission: 'debugger',
          title: 'Bad hash',
          summary: 'ready with wrong source hash',
          record: baselineWorld('ws-badhash'),
          sourceRefs: [
            { artifactId: source.manifest.artifactId, expectedHash: 'sha256:deadbeefdeadbeefdeadbeefdeadbeef' },
          ],
          status: 'ready',
        })),
    ).rejects.toThrow(/INVESTIGATION_HASH_MISMATCH|INVESTIGATION_REF_UNRESOLVED|INVESTIGATION_READY_DENIED/);
    await expect(
      async () =>
        await service.writeRecord(SESSION_ID, () => ({
          kind: 'claim',
          mission: 'debugger',
          title: 'Invalid body',
          summary: 'cannot be ready',
          record: { claimId: 'broken' },
          sourceRefs: [{ artifactId: source.manifest.artifactId, expectedHash: source.contentHash }],
          status: 'ready',
        })),
    ).rejects.toThrow(/INVESTIGATION_SCHEMA_INVALID/);
    await expect(
      async () =>
        await service.writeRecord(SESSION_ID, () => ({
          kind: 'ghost',
          mission: 'debugger',
          title: 'Unknown kind',
          summary: 'unregistered',
          record: baselineWorld(),
          status: 'ready',
        })),
    ).rejects.toThrow(/INVESTIGATION_KIND_UNKNOWN/);
    const { resolver, service: planted } = createInvestigationHarness();
    const disk = await writeDraft(planted, 'world_state', baselineWorld('ws-planted-ready'));
    forceReadyEmptySourceRefs(resolver, disk.manifest.artifactId);
    await expect(async () => (await planted.snapshot(SESSION_ID)).record(disk.manifest.artifactId)).rejects.toThrow(
      /INVESTIGATION_READY_DENIED|INVESTIGATION_INDEX_CORRUPT/,
    );
    await expect(async () => (await planted.snapshot(SESSION_ID)).list()).rejects.toThrow(
      /INVESTIGATION_READY_DENIED|INVESTIGATION_INDEX_CORRUPT/,
    );
  });

  it('investigation.contract.epistemic.order', async () => {
    expect.hasAssertions();
    expect(epistemicRank('unknown')).toBe(0);
    expect(epistemicRank('inferred')).toBe(1);
    expect(epistemicRank('derived')).toBe(2);
    expect(epistemicRank('observed')).toBe(3);
    expect(epistemicRank('unknown') < epistemicRank('inferred')).toBe(true);
    const { resolver, service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld());
    const sourceClaim = await writeDraft(service, 'claim', hypothesisClaim('ws-baseline'));
    const source = sourceClaim.record as ClaimRecord;
    const upgraded: ClaimRecord = {
      ...source,
      claimId: 'claim-upgraded',
      projectionKind: 'compact',
      epistemic: 'observed',
      compactProvenance: [
        {
          sourceClaimId: source.claimId,
          sourceEpistemicStatus: source.epistemic,
          sourceVerificationLevel: source.verification,
        },
      ],
    };
    await expect(async () => await writeDraft(service, 'claim', upgraded)).rejects.toThrow(
      /S-CLAIM-01|INVESTIGATION_INVARIANT_VIOLATION/,
    );
    const legal: ClaimRecord = {
      ...source,
      claimId: 'claim-compact',
      projectionKind: 'compact',
      epistemic: 'inferred',
      compactProvenance: [
        {
          sourceClaimId: source.claimId,
          sourceEpistemicStatus: source.epistemic,
          sourceVerificationLevel: source.verification,
        },
      ],
    };
    const projected = await writeDraft(service, 'claim', legal);
    expect((projected.record as ClaimRecord).epistemic).toBe('inferred');
    expect(readArtifactPage(resolver, SESSION_ID, projected.contentUri).text).toContain('claim-compact');
  });

  it('investigation.contract.s-claim.positive-negative', async () => {
    expect.hasAssertions();
    const { service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld());
    const sourceClaim = await writeDraft(service, 'claim', observedClaim('ws-baseline'));
    const source = sourceClaim.record as ClaimRecord;
    const positive: ClaimRecord = {
      ...source,
      claimId: 'claim-view',
      projectionKind: 'view',
      epistemic: 'derived',
      compactProvenance: [
        {
          sourceClaimId: source.claimId,
          sourceEpistemicStatus: source.epistemic,
          sourceVerificationLevel: source.verification,
        },
      ],
    };
    expect((await writeDraft(service, 'claim', positive)).manifest.kind).toBe('claim');
    const missingProvenance: ClaimRecord = {
      ...source,
      claimId: 'claim-missing',
      projectionKind: 'report',
      compactProvenance: null,
    };
    await expect(async () => await writeDraft(service, 'claim', missingProvenance)).rejects.toThrow(
      /S-CLAIM-01|compactProvenance/,
    );
    const mismatch: ClaimRecord = {
      ...source,
      claimId: 'claim-mismatch',
      projectionKind: 'compact',
      compactProvenance: [
        {
          sourceClaimId: source.claimId,
          sourceEpistemicStatus: 'unknown',
          sourceVerificationLevel: source.verification,
        },
      ],
    };
    await expect(async () => await writeDraft(service, 'claim', mismatch)).rejects.toThrow(
      /S-CLAIM-01|INVESTIGATION_INVARIANT_VIOLATION/,
    );
    const missingSource: ClaimRecord = {
      ...source,
      claimId: 'claim-ghost',
      projectionKind: 'compact',
      compactProvenance: [
        {
          sourceClaimId: 'claim-does-not-exist',
          sourceEpistemicStatus: 'observed',
          sourceVerificationLevel: 'observed',
        },
      ],
    };
    await expect(async () => await writeDraft(service, 'claim', missingSource)).rejects.toThrow(
      /S-CLAIM-01|INVESTIGATION_INVARIANT_VIOLATION/,
    );
    const reportClaim: ClaimRecord = {
      ...source,
      claimId: 'claim-in-report',
      projectionKind: 'report',
      compactProvenance: [],
    };
    await expect(async () => await writeDraft(service, 'claim', reportClaim)).rejects.toThrow(
      /S-CLAIM-01|compactProvenance|INVESTIGATION_INVARIANT_VIOLATION|INVESTIGATION_SCHEMA_INVALID/,
    );
    await expect(
      async () =>
        await service.writeRecord(SESSION_ID, () => ({
          kind: 'report',
          mission: 'debugger',
          title: 'Unresolved claim in ready report',
          summary: 'ready report requires resolvable claims',
          record: sampleReport({ claimIds: ['claim-does-not-exist'] }),
          sourceRefs: [{ artifactId: sourceClaim.manifest.artifactId, expectedHash: sourceClaim.contentHash }],
          status: 'ready',
        })),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED|S-CLAIM-01/);
  });

  it('investigation.contract.s-causal.positive-negative', { timeout: 15_000 }, async () => {
    expect.hasAssertions();
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    await writeDraft(service, 'world_state', baselineWorld('ws-a'));
    await writeDraft(service, 'world_state', exclusiveWorld('ws-b'));
    await writeDraft(service, 'world_state', baselineWorld('ws-c'));
    const hyp = await writeDraft(service, 'claim', hypothesisClaim('ws-a'));
    const verify = await writeDraft(service, 'evidence', evidenceOf('ws-c', note, 'ev-verify'));
    await writeDraft(
      service,
      'experiment',
      recordedExperiment({
        hypothesisClaimId: (hyp.record as ClaimRecord).claimId,
        baselineWorldStateId: 'ws-a',
        variantWorldStateId: 'ws-b',
        restoredWorldStateId: 'ws-c',
        verifyEvidenceIds: ['ev-verify'],
      }),
    );
    expect(verify.manifest.kind).toBe('evidence');
    const causal: ClaimRecord = {
      ...hypothesisClaim('ws-a', 'claim-causal'),
      claimKind: 'causal_conclusion',
      experimentId: 'exp-1',
      declaresCounterfactual: false,
      epistemic: 'derived',
      verification: 'replay_counterfactual',
    };
    expect(isCausalOrCounterfactualClaim(causal)).toBe(true);
    expect((await writeDraft(service, 'claim', causal)).record).toMatchObject({ experimentId: 'exp-1' });
    await expect(
      async () =>
        await writeDraft(service, 'claim', {
          ...causal,
          claimId: 'claim-none',
          experimentId:
            (await writeDraft(
              service,
              'experiment',
              recordedExperiment({
                experimentId: 'exp-none',
                hypothesisClaimId: (hyp.record as ClaimRecord).claimId,
                baselineWorldStateId: 'ws-a',
                variantWorldStateId: 'ws-b',
                restoredWorldStateId: 'ws-c',
                verifyEvidenceIds: ['ev-verify'],
                interventionType: 'none',
              }),
            ),
            'exp-none'),
        }),
    ).rejects.toThrow(/S-CAUSAL-01/);
    await expect(
      async () =>
        await writeDraft(service, 'claim', {
          ...causal,
          claimId: 'claim-unresolved',
          experimentId: 'exp-missing',
        }),
    ).rejects.toThrow(/S-CAUSAL-01|INVESTIGATION_REF_UNRESOLVED/);
    await expect(
      async () =>
        await writeDraft(service, 'claim', {
          ...causal,
          claimId: 'claim-norestore',
          experimentId:
            (await writeDraft(
              service,
              'experiment',
              recordedExperiment({
                experimentId: 'exp-norestore',
                hypothesisClaimId: (hyp.record as ClaimRecord).claimId,
                baselineWorldStateId: 'ws-a',
                variantWorldStateId: 'ws-b',
                restoredWorldStateId: 'ws-c',
                verifyEvidenceIds: ['ev-verify'],
                baselineRestored: false,
              }),
            ),
            'exp-norestore'),
        }),
    ).rejects.toThrow(/S-CAUSAL-01|S-RDC-01/);
    const forged = await writeDraft(
      service,
      'experiment',
      recordedExperiment({
        experimentId: 'exp-forged-hash',
        hypothesisClaimId: (hyp.record as ClaimRecord).claimId,
        baselineWorldStateId: 'ws-a',
        variantWorldStateId: 'ws-b',
        restoredWorldStateId: 'ws-c',
        verifyEvidenceIds: ['ev-verify'],
      }),
    );
    overwriteInvestigationRecordBody(
      resolver,
      forged.manifest.artifactId,
      recordedExperiment({
        experimentId: 'exp-forged-hash',
        hypothesisClaimId: (hyp.record as ClaimRecord).claimId,
        baselineWorldStateId: 'ws-a',
        variantWorldStateId: 'ws-b',
        restoredWorldStateId: 'ws-c',
        verifyEvidenceIds: ['ev-verify'],
        interventionType: 'none',
      }),
    );
    await expect(async () =>
      (await service.snapshot(SESSION_ID)).lookup().getExperiment('exp-forged-hash'),
    ).rejects.toThrow(/INVESTIGATION_HASH_MISMATCH|INVESTIGATION_INDEX_CORRUPT/);
    await expect(
      async () =>
        await writeDraft(service, 'claim', {
          ...causal,
          claimId: 'claim-forged-hash',
          experimentId: 'exp-forged-hash',
        }),
    ).rejects.toThrow(/INVESTIGATION_HASH_MISMATCH|INVESTIGATION_INDEX_CORRUPT|S-CAUSAL-01/);
    const driftCase = createInvestigationHarness();
    const driftNote = seedNote(driftCase.resolver);
    await writeDraft(driftCase.service, 'world_state', baselineWorld('ws-a'));
    await writeDraft(driftCase.service, 'world_state', exclusiveWorld('ws-b'));
    await writeDraft(driftCase.service, 'world_state', baselineWorld('ws-c'));
    await writeDraft(driftCase.service, 'claim', hypothesisClaim('ws-a'));
    await writeDraft(driftCase.service, 'evidence', evidenceOf('ws-c', driftNote, 'ev-verify'));
    await writeDraft(
      driftCase.service,
      'experiment',
      recordedExperiment({
        hypothesisClaimId: 'claim-hyp',
        baselineWorldStateId: 'ws-a',
        variantWorldStateId: 'ws-b',
        restoredWorldStateId: 'ws-c',
        verifyEvidenceIds: ['ev-verify'],
      }),
    );
    const liveCausal = await writeDraft(driftCase.service, 'claim', {
      ...causal,
      claimId: 'claim-verify-drift',
    });
    driftCase.resolver.write(SESSION_ID, driftNote.uri, '{"note":"verify-evidence-drifted"}\n', {
      mimeType: 'application/json',
    });
    const drifted = /INVESTIGATION_HASH_MISMATCH|INVESTIGATION_REF_UNRESOLVED|S-CAUSAL-01|S-RDC-01/;
    await expect(async () =>
      (await driftCase.service.snapshot(SESSION_ID)).record(liveCausal.manifest.artifactId),
    ).rejects.toThrow(drifted);
    await expect(async () =>
      (await driftCase.service.snapshot(SESSION_ID)).lookup().getExperiment('exp-1'),
    ).rejects.toThrow(drifted);
    await expect(async () =>
      (await driftCase.service.snapshot(SESSION_ID)).lookup().getClaim('claim-verify-drift'),
    ).rejects.toThrow(drifted);
  });

  it('investigation.contract.s-ctx.read-invariants', async () => {
    expect.hasAssertions();
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    await writeDraft(service, 'world_state', baselineWorld('ws-sctx'));
    const evidence = await writeDraft(service, 'evidence', evidenceOf('ws-sctx', note, 'ev-sctx'));
    expect((await service.snapshot(SESSION_ID)).record(evidence.manifest.artifactId).record).toMatchObject({
      evidenceId: 'ev-sctx',
      artifactRefs: [{ uri: note.uri, expectedHash: note.hash }],
    });
    resolver.write(SESSION_ID, note.uri, '{"note":"mutated-after-write"}\n', { mimeType: 'application/json' });
    const closed = /INVESTIGATION_HASH_MISMATCH|INVESTIGATION_REF_UNRESOLVED|S-CTX-01/;
    await expect(async () => (await service.snapshot(SESSION_ID)).record(evidence.manifest.artifactId)).rejects.toThrow(
      closed,
    );
    await expect(async () => (await service.snapshot(SESSION_ID)).list({ kind: 'evidence' })).rejects.toThrow(closed);
    await expect(async () => (await service.snapshot(SESSION_ID)).lookup().getEvidence('ev-sctx')).rejects.toThrow(
      closed,
    );
  });

  it('investigation.contract.s-causal.ready-denied-without-experiment', async () => {
    expect.hasAssertions();
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-a'));
    await writeDraft(service, 'world_state', exclusiveWorld('ws-b'));
    await writeDraft(service, 'world_state', baselineWorld('ws-c'));
    await writeDraft(service, 'claim', hypothesisClaim('ws-a'));
    await writeDraft(service, 'evidence', evidenceOf('ws-c', note, 'ev-verify'));
    const missingExperiment: ClaimRecord = {
      ...hypothesisClaim('ws-a', 'claim-causal-ready'),
      claimKind: 'causal_conclusion',
      experimentId: null,
      declaresCounterfactual: false,
      epistemic: 'derived',
      verification: 'replay_counterfactual',
    };
    await expect(
      async () =>
        await service.writeRecord(SESSION_ID, () => ({
          kind: 'claim',
          mission: 'debugger',
          title: 'Causal without experiment',
          summary: 'must not become ready',
          record: missingExperiment,
          sourceRefs: [{ artifactId: world.manifest.artifactId, expectedHash: world.contentHash }],
          status: 'ready',
        })),
    ).rejects.toThrow(/S-CAUSAL-01|experimentId|INVESTIGATION_SCHEMA_INVALID|INVESTIGATION_READY_DENIED/);
    await writeDraft(
      service,
      'experiment',
      recordedExperiment({
        experimentId: 'exp-designed',
        hypothesisClaimId: 'claim-hyp',
        baselineWorldStateId: 'ws-a',
        variantWorldStateId: 'ws-b',
        restoredWorldStateId: 'ws-c',
        verifyEvidenceIds: ['ev-verify'],
        status: 'designed',
      }),
    );
    const designed: ClaimRecord = {
      ...missingExperiment,
      claimId: 'claim-designed-exp',
      experimentId: 'exp-designed',
    };
    await expect(
      async () =>
        await service.writeRecord(SESSION_ID, () => ({
          kind: 'claim',
          mission: 'debugger',
          title: 'Causal on designed experiment',
          summary: 'must not become ready',
          record: designed,
          sourceRefs: [{ artifactId: world.manifest.artifactId, expectedHash: world.contentHash }],
          status: 'ready',
        })),
    ).rejects.toThrow(/S-CAUSAL-01|INVESTIGATION_READY_DENIED|INVESTIGATION_INVARIANT_VIOLATION/);
  });

  it('investigation.contract.skeptic.challenge-shape', async () => {
    expect.hasAssertions();
    const { service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld());
    const hyp = await writeDraft(service, 'claim', hypothesisClaim('ws-baseline'));
    const written = await writeDraft(
      service,
      'challenge',
      sampleChallenge({
        targetId: (hyp.record as ClaimRecord).claimId,
        requiredFollowUp: 'Sample the first diverging event color.',
      }),
    );
    expect(written.manifest.kind).toBe('challenge');
    expect(written.record).toMatchObject({
      challengeId: 'ch-1',
      targetRef: { type: 'claim', id: 'claim-hyp' },
      challengeKind: 'missing_evidence',
      requiredFollowUp: 'Sample the first diverging event color.',
      status: 'open',
    });
    await expect(
      async () =>
        await writeDraft(
          service,
          'challenge',
          sampleChallenge({
            challengeId: 'ch-ghost',
            targetId: 'claim-does-not-exist',
          }),
        ),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
    await expect(
      async () =>
        await writeDraft(
          service,
          'challenge',
          sampleChallenge({
            challengeId: 'ch-resolved-gap',
            targetId: (hyp.record as ClaimRecord).claimId,
            status: 'resolved',
          }),
        ),
    ).rejects.toThrow(/resolutionClaimId|INVESTIGATION_SCHEMA_INVALID/);
    // An open gap that names nothing it would change is a note, and a gap left as it is says why.
    const { impact: _impact, ...withoutImpact } = sampleChallenge({
      challengeId: 'ch-note',
      targetId: (hyp.record as ClaimRecord).claimId,
    });
    await expect(async () => await writeDraft(service, 'challenge', withoutImpact)).rejects.toThrow(/impact/);
    await expect(async () => await writeDraft(service, 'challenge', { ...withoutImpact, impact: {} })).rejects.toThrow(
      /impact/,
    );
    // Either consequence alone qualifies: an Analyzer gap overturns a relation, an Optimizer gap redirects the user.
    for (const mission of ['analyzer', 'optimizer'] as const) {
      const challenge = sampleChallenge({
        challengeId: `ch-${mission}`,
        mission,
        targetId: (hyp.record as ClaimRecord).claimId,
      });
      expect(Object.keys(challenge.impact ?? {})).toHaveLength(1);
      await expect((async () => await writeDraft(service, 'challenge', challenge))()).resolves.not.toThrow();
    }
    const { resolutionNote: _note, ...withoutNote } = sampleChallenge({
      challengeId: 'ch-left',
      targetId: (hyp.record as ClaimRecord).claimId,
      status: 'wont_fix',
    });
    await expect(async () => await writeDraft(service, 'challenge', withoutNote)).rejects.toThrow(/resolutionNote/);
    const source = readRepo('resources/agent-runtime/skills/skeptic-review/SKILL.md');
    expect(source).toMatch(/ChallengeRecord/);
    expect(source).toMatch(/requiredFollowUp/);
    expect(source).toMatch(/task_create/);
  });

  it('investigation.contract.checkpoint.ids-resolvable', async () => {
    expect.hasAssertions();
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-a'));
    await writeDraft(service, 'world_state', exclusiveWorld('ws-b'));
    await writeDraft(service, 'world_state', baselineWorld('ws-c'));
    const hyp = await writeDraft(service, 'claim', hypothesisClaim('ws-a'));
    await writeDraft(service, 'evidence', evidenceOf('ws-c', note, 'ev-verify'));
    const experiment = await writeDraft(
      service,
      'experiment',
      recordedExperiment({
        hypothesisClaimId: (hyp.record as ClaimRecord).claimId,
        baselineWorldStateId: 'ws-a',
        variantWorldStateId: 'ws-b',
        restoredWorldStateId: 'ws-c',
        verifyEvidenceIds: ['ev-verify'],
      }),
    );
    const challenge = await writeDraft(
      service,
      'challenge',
      sampleChallenge({
        targetId: (hyp.record as ClaimRecord).claimId,
      }),
    );
    const checkpoint = await writeDraft(
      service,
      'checkpoint',
      sampleCheckpoint({
        established: [(hyp.record as ClaimRecord).claimId],
        completedExperiments: ['exp-1'],
        currentWorldStateId: 'ws-a',
        criticalArtifactRefs: [
          world.manifest.artifactId,
          experiment.manifest.artifactId,
          challenge.manifest.artifactId,
        ],
        reasonForReplan: 'Structural assumption collapsed.',
      }),
    );
    expect(checkpoint.manifest.kind).toBe('checkpoint');
    expect(checkpoint.record).toMatchObject({
      checkpointId: 'cp-1',
      currentWorldStateId: 'ws-a',
      completedExperiments: ['exp-1'],
    });
    await expect(
      async () =>
        await writeDraft(
          service,
          'checkpoint',
          sampleCheckpoint({
            checkpointId: 'cp-ghost-exp',
            completedExperiments: ['exp-missing'],
            currentWorldStateId: 'ws-a',
            criticalArtifactRefs: [world.manifest.artifactId],
          }),
        ),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
    const method = readRepo('resources/agent-runtime/skills/debugger-causal-method/SKILL.md');
    expect(method).toMatch(/First Bad Event/);
    expect(method).toMatch(/Hypothesis Matrix/);
    expect(method).toMatch(/Counterfactual/);
    const execution = readRepo('resources/agent-runtime/skills/renderdoc-execution/SKILL.md');
    for (const source of [method, execution]) expect(source).not.toMatch(/^allowed-tools:/m);
    expect(execution).toMatch(/subagent/);
    expect(execution).toMatch(/task_create/);
    expect(execution).toMatch(/executionEvidence/);
  });

  it('investigation.contract.s-rdc.positive-negative', async () => {
    expect.hasAssertions();
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    const base = await writeDraft(service, 'world_state', baselineWorld('ws-base'));
    // Writing a mutated WorldState preserves its recorded validity without silent write-time pollution or closure ID rotation.
    const variant = await writeDraft(service, 'world_state', exclusiveWorld('ws-var', true));
    expect(variant.record).toMatchObject({ validity: 'valid' });
    const variantEvidence = await writeDraft(service, 'evidence', evidenceOf('ws-var', note, 'ev-var'));
    expect(variantEvidence.record).toMatchObject({ stale: false });
    const variantClaim = await writeDraft(service, 'claim', observedClaim('ws-var', 'claim-var', ['ev-var']));
    await writeDraft(service, 'world_state', baselineWorld('ws-restored'));
    await writeDraft(service, 'claim', hypothesisClaim('ws-base'));
    await writeDraft(service, 'evidence', evidenceOf('ws-restored', note, 'ev-rdc'));
    await expect(
      async () =>
        await writeDraft(
          service,
          'experiment',
          recordedExperiment({
            experimentId: 'exp-fake-ev',
            hypothesisClaimId: 'claim-hyp',
            baselineWorldStateId: 'ws-base',
            variantWorldStateId: 'ws-var',
            restoredWorldStateId: 'ws-restored',
            verifyEvidenceIds: ['ev-does-not-exist'],
          }),
        ),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED|S-RDC-01/);
    // A ready report relying on a mutated WorldState without a closed isolated experiment fails S-RDC-01 fail-fast.
    await expect(
      async () =>
        await writeReadyReport(service, {
          mission: 'debugger',
          source: variantClaim,
          claimIds: ['claim-var'],
          evidenceIds: ['ev-var'],
        }),
    ).rejects.toThrow(/S-RDC-01/);
    // Closing the experiment with verified rollback satisfies S-RDC-01 without generating shadow supersede copies.
    await writeDraft(
      service,
      'experiment',
      recordedExperiment({
        experimentId: 'exp-closed',
        hypothesisClaimId: 'claim-hyp',
        baselineWorldStateId: 'ws-base',
        variantWorldStateId: 'ws-var',
        restoredWorldStateId: 'ws-restored',
        verifyEvidenceIds: ['ev-rdc'],
      }),
    );
    expect(
      (
        await writeReadyReport(service, {
          mission: 'debugger',
          source: variantClaim,
          claimIds: ['claim-var'],
          evidenceIds: ['ev-var'],
          experimentIds: ['exp-closed'],
        })
      ).manifest.status,
    ).toBe('ready');
    // Explicitly recording a polluted WorldState prevents ready report completion.
    await writeDraft(service, 'world_state', { ...exclusiveWorld('ws-dirty', true), validity: 'polluted' });
    const dirtyClaim = await writeDraft(service, 'claim', hypothesisClaim('ws-dirty', 'claim-dirty'));
    await expect(
      async () =>
        await writeReadyReport(service, {
          mission: 'debugger',
          source: dirtyClaim,
          claimIds: ['claim-dirty'],
        }),
    ).rejects.toThrow(/S-RDC-01/);
    expect(base.manifest.kind).toBe('world_state');
  });

  it('investigation.contract.non-invasion', () => {
    expect.hasAssertions();
    const task = readRepo('src/main/agent-runtime/tasks/TaskContracts.ts');
    const profile = readRepo('src/shared/types/agentManifest.ts');
    const message = readRepo('src/shared/types/conversation.ts');
    for (const source of [task, profile, message]) {
      expect(source).not.toMatch(/worldStateId|claimKind|compactProvenance|rdc\.investigation\.v1/);
    }
    expect(task).toMatch(/export interface TaskRecord/);
    expect(profile).toMatch(/export interface AgentManifestDefinition/);
    expect(message).toMatch(/export interface ConversationMessage/);
    expect(BUILTIN_AGENT_TOOL_IDS).not.toContain('investigation_graph');
  });

  it('investigation.contract.rail.five-cards', () => {
    expect.hasAssertions();
    const rail = readRepo('src/renderer/features/right-rail/SessionRightRail.tsx');
    expect(rail).toContain('id="tasks"');
    expect(rail).toContain('id="artifacts"');
    expect(rail).toContain('id="outputs"');
    expect(rail).toContain('id="context"');
    expect(rail).toContain('id="capture"');
    expect(rail).toMatch(/id="tasks"[\s\S]*id="artifacts"[\s\S]*id="outputs"[\s\S]*id="context"[\s\S]*id="capture"/);
  });

  it('investigation.contract.analyzer.claimkind-layer', async () => {
    expect.hasAssertions();
    const fixture = JSON.parse(readRepo('src/main/investigation/__fixtures__/analyzer-architecture-oracle.json')) as {
      oracle: {
        legal: Array<{
          id: string;
          claimKind: ClaimRecord['claimKind'];
          epistemic: ClaimRecord['epistemic'];
          verification: ClaimRecord['verification'];
          layer: string;
        }>;
        illegal: Array<{
          id: string;
          claimKind: ClaimRecord['claimKind'];
          epistemic: ClaimRecord['epistemic'];
          verification: ClaimRecord['verification'];
          reason: string;
        }>;
      };
    };
    expect(fixture.oracle.legal).toHaveLength(3);
    expect(fixture.oracle.illegal.map((entry) => entry.reason)).toEqual([
      'authoring-as-observed',
      'authoring-as-reconstructed',
      'authoring-upgraded-to-observed',
    ]);
    const { service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld(), { mission: 'analyzer' });
    for (const entry of fixture.oracle.legal) {
      const base =
        entry.claimKind === 'observed_fact'
          ? observedClaim('ws-baseline', entry.id)
          : entry.claimKind === 'derived_structure'
            ? derivedStructureClaim('ws-baseline', entry.id)
            : hypothesisClaim('ws-baseline', entry.id);
      const written = await writeDraft(
        service,
        'claim',
        {
          ...base,
          claimKind: entry.claimKind,
          epistemic: entry.epistemic,
          verification: entry.verification,
          statement: entry.layer,
        },
        { mission: 'analyzer' },
      );
      expect(written.record).toMatchObject({ claimKind: entry.claimKind, epistemic: entry.epistemic });
    }
    for (const entry of fixture.oracle.illegal) {
      await expect(
        async () =>
          await writeDraft(
            service,
            'claim',
            {
              ...observedClaim('ws-baseline', entry.id),
              claimKind: entry.claimKind,
              epistemic: entry.epistemic,
              verification: entry.verification,
              statement: entry.reason,
            },
            { mission: 'analyzer' },
          ),
      ).rejects.toThrow(/ANALYZER-LAYER|claimKind|layer/);
    }
    const authoring = await writeDraft(service, 'claim', hypothesisClaim('ws-baseline', 'claim-authoring-src'), {
      mission: 'analyzer',
    });
    const authoringRecord = authoring.record as ClaimRecord;
    await expect(
      async () =>
        await writeDraft(
          service,
          'claim',
          {
            ...observedClaim('ws-baseline', 'claim-proj-authoring-as-observed'),
            projectionKind: 'report',
            compactProvenance: [
              {
                sourceClaimId: authoringRecord.claimId,
                sourceEpistemicStatus: authoringRecord.epistemic,
                sourceVerificationLevel: authoringRecord.verification,
              },
            ],
          },
          { mission: 'analyzer' },
        ),
    ).rejects.toThrow(/ANALYZER-LAYER|claimKind|layer|S-CLAIM-01/);
    await expect(
      async () =>
        await writeDraft(
          service,
          'claim',
          {
            ...hypothesisClaim('ws-baseline', 'claim-proj-skip-layer'),
            claimKind: 'semantic_inference',
            epistemic: 'observed',
            verification: 'observed',
            projectionKind: 'compact',
            compactProvenance: [
              {
                sourceClaimId: authoringRecord.claimId,
                sourceEpistemicStatus: authoringRecord.epistemic,
                sourceVerificationLevel: authoringRecord.verification,
              },
            ],
          },
          { mission: 'analyzer' },
        ),
    ).rejects.toThrow(/ANALYZER-LAYER|claimKind|layer|S-CLAIM-01/);
    await expect(async () => {
      const misprojected = await writeDraft(service, 'claim', {
        ...observedClaim('ws-baseline', 'claim-report-authoring-as-observed'),
        projectionKind: 'report',
        compactProvenance: [
          {
            sourceClaimId: authoringRecord.claimId,
            sourceEpistemicStatus: authoringRecord.epistemic,
            sourceVerificationLevel: authoringRecord.verification,
          },
        ],
      });
      await service.writeRecord(SESSION_ID, () => ({
        kind: 'report',
        mission: 'analyzer',
        title: 'Illegal authoring projection',
        summary: 'report path must carry Analyzer mission context',
        record: sampleReport({
          mission: 'analyzer',
          claimIds: [misprojected.manifest.artifactId],
          reportContract: sampleReportContract([authoring.manifest.artifactId]),
        }),
        sourceRefs: [{ artifactId: authoring.manifest.artifactId, expectedHash: authoring.contentHash }],
        status: 'ready',
      }));
    }).rejects.toThrow(/ANALYZER-LAYER|claimKind|layer|S-CLAIM-01/);
    const method = readRepo('resources/agent-runtime/skills/analyzer-architecture-method/SKILL.md');
    expect(method).toMatch(/Observed/);
    expect(method).toMatch(/Reconstructed/);
    expect(method).toMatch(/Authoring/);
    expect(method).toMatch(/Architecture Model/);
    const coordinator = readRepo('resources/agent-runtime/skills/analyzer-coordinator/SKILL.md');
    expect(coordinator).toMatch(/\$analyzer-architecture-method/);
    expect(coordinator).toContain('Observed / Reconstructed / Authoring');
  });

  it('investigation.contract.optimizer.rollback-close', async () => {
    expect.hasAssertions();
    const fixture = JSON.parse(readRepo('src/main/investigation/__fixtures__/optimizer-experiment-oracle.json')) as {
      oracle: {
        closeLegal: {
          interventionType: string;
          status: 'recorded';
          executed: boolean;
          baselineRestored: boolean;
          verifyEvidenceIds: string[];
        };
        closeIllegal: Array<{
          id: string;
          interventionType: string;
          status: 'recorded';
          executed: boolean;
          baselineRestored: boolean;
          verifyEvidenceIds: string[];
          reason: string;
        }>;
      };
    };
    expect(fixture.oracle.closeIllegal.map((entry) => entry.reason)).toEqual([
      'mutate-without-rollback',
      'none-is-not-counterfactual',
    ]);
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    await writeDraft(service, 'world_state', baselineWorld('ws-base'), { mission: 'optimizer' });
    await writeDraft(service, 'world_state', exclusiveWorld('ws-var'), { mission: 'optimizer' });
    await writeDraft(service, 'world_state', baselineWorld('ws-restored'), { mission: 'optimizer' });
    await writeDraft(service, 'claim', hypothesisClaim('ws-base', 'claim-opt'), { mission: 'optimizer' });
    await writeDraft(
      service,
      'evidence',
      { ...evidenceOf('ws-restored', note, 'ev-verify'), mission: 'optimizer' },
      { mission: 'optimizer' },
    );
    const legal = await writeDraft(
      service,
      'experiment',
      recordedExperiment({
        experimentId: 'exp-opt-legal',
        hypothesisClaimId: 'claim-opt',
        baselineWorldStateId: 'ws-base',
        variantWorldStateId: 'ws-var',
        restoredWorldStateId: 'ws-restored',
        verifyEvidenceIds: fixture.oracle.closeLegal.verifyEvidenceIds,
        interventionType: fixture.oracle.closeLegal.interventionType,
        status: fixture.oracle.closeLegal.status,
        executed: fixture.oracle.closeLegal.executed,
        baselineRestored: fixture.oracle.closeLegal.baselineRestored,
      }),
      { mission: 'optimizer' },
    );
    expect(legal.record).toMatchObject({ status: 'recorded', experimentId: 'exp-opt-legal' });
    for (const entry of fixture.oracle.closeIllegal) {
      await expect(
        async () =>
          await writeDraft(
            service,
            'experiment',
            recordedExperiment({
              experimentId: entry.id,
              hypothesisClaimId: 'claim-opt',
              baselineWorldStateId: 'ws-base',
              variantWorldStateId: 'ws-var',
              restoredWorldStateId: 'ws-restored',
              verifyEvidenceIds: entry.verifyEvidenceIds,
              interventionType: entry.interventionType,
              status: entry.status,
              executed: entry.executed,
              baselineRestored: entry.baselineRestored,
            }),
            { mission: 'optimizer' },
          ),
      ).rejects.toThrow(/S-RDC-01|S-CAUSAL-01|rollback|none/);
    }
    await expect(
      async () =>
        await writeDraft(
          service,
          'experiment',
          recordedExperiment({
            experimentId: 'exp-disguised-debugger',
            hypothesisClaimId: 'claim-opt',
            baselineWorldStateId: 'ws-base',
            variantWorldStateId: 'ws-var',
            restoredWorldStateId: 'ws-restored',
            verifyEvidenceIds: [],
            executed: false,
            baselineRestored: false,
            actionClass: 'C',
          }),
          { mission: 'debugger' },
        ),
    ).rejects.toThrow(/S-RDC-01|S-CAUSAL-01|rollback|none/);
    await expect(
      async () =>
        await writeDraft(
          service,
          'experiment',
          recordedExperiment({
            experimentId: 'exp-debugger-no-rollback',
            hypothesisClaimId: 'claim-opt',
            baselineWorldStateId: 'ws-base',
            variantWorldStateId: 'ws-var',
            restoredWorldStateId: 'ws-restored',
            verifyEvidenceIds: [],
            executed: false,
            baselineRestored: false,
          }),
          { mission: 'debugger' },
        ),
    ).rejects.toThrow(/S-RDC-01|S-CAUSAL-01|rollback|none/);
    const legalSource = (await service.snapshot(SESSION_ID)).lookup().getClaim('claim-opt');
    expect(legalSource).toBeTruthy();
    if (!legalSource) throw new Error('expected optimizer hypothesis');
    await expect(
      async () =>
        await service.writeRecord(SESSION_ID, () => ({
          kind: 'report',
          mission: 'optimizer',
          title: 'Empty claims fake artifacts',
          summary: 'must not become ready',
          record: sampleReport({
            mission: 'optimizer',
            claimIds: [],
            reportContract: sampleReportContract(['artifact-does-not-exist']),
          }),
          sourceRefs: [{ artifactId: legal.manifest.artifactId, expectedHash: legal.contentHash }],
          status: 'ready',
        })),
    ).rejects.toThrow(/S-CLAIM-01|INVESTIGATION_REF_UNRESOLVED|artifact|claimIds/);
    plantInvestigationRecord(resolver, {
      artifactId: 'art-exp-disguised-plant',
      kind: 'experiment',
      recordType: 'ExperimentRecord',
      recordKey: 'exp-planted-no-rollback',
      record: recordedExperiment({
        experimentId: 'exp-planted-no-rollback',
        hypothesisClaimId: 'claim-opt',
        baselineWorldStateId: 'ws-base',
        variantWorldStateId: 'ws-var',
        restoredWorldStateId: 'ws-restored',
        verifyEvidenceIds: [],
        executed: false,
        baselineRestored: false,
      }),
    });
    await expect(
      async () =>
        await service.writeRecord(SESSION_ID, () => ({
          kind: 'report',
          mission: 'optimizer',
          title: 'Cite disguised experiment',
          summary: 'masqueraded debugger experiment is not qualifying',
          record: sampleReport({
            mission: 'optimizer',
            claimIds: [legalSource.claimId],
            experimentIds: ['exp-planted-no-rollback'],
            reportContract: sampleReportContract([legal.manifest.artifactId]),
          }),
          sourceRefs: [{ artifactId: legal.manifest.artifactId, expectedHash: legal.contentHash }],
          status: 'ready',
        })),
    ).rejects.toThrow(/S-RDC-01|S-CAUSAL-01|rollback|INVESTIGATION_REF_UNRESOLVED|INVESTIGATION_INVARIANT/);
    const coordinator = readRepo('resources/agent-runtime/skills/optimizer-coordinator/SKILL.md');
    expect(coordinator).toMatch(/\$optimization-experiment/);
    expect(coordinator).toMatch(/A-B-A/);
    const experimentSkill = readRepo('resources/agent-runtime/skills/optimization-experiment/SKILL.md');
    expect(experimentSkill).toMatch(/rollback/);
    expect(experimentSkill).toMatch(/intervention\.type != none|intervention\.type == none/);
    const report = readRepo('resources/agent-runtime/skills/report-composition/SKILL.md');
    expect(report).toMatch(/reportContract/);
    expect(report).toMatch(/candidateStatus/);
  });

  it('investigation.contract.txn.atomic-recover', async () => {
    expect.hasAssertions();
    const { sessionPath } = createInvestigationHarness();
    const world = await writeDraft(
      reopenInvestigationHarness(sessionPath).service,
      'world_state',
      baselineWorld('ws-txn-contract'),
    );
    const crashing = reopenInvestigationHarness(sessionPath, {
      onPersistBoundary: (boundary) => {
        if (boundary === 'temp:content') throw new Error('fault:temp-content');
      },
    });
    await expect(
      async () =>
        await crashing.service.writeRecord(SESSION_ID, () => ({
          kind: 'world_state',
          mission: 'debugger',
          title: 'v2',
          summary: 'must roll back',
          record: baselineWorld('ws-txn-contract'),
          supersedes: world.manifest.artifactId,
        })),
    ).rejects.toThrow(/fault:temp-content|INVESTIGATION_/);
    const afterRollback = reopenInvestigationHarness(sessionPath);
    expect((await afterRollback.service.snapshot(SESSION_ID)).list()).toHaveLength(1);
    expect((await afterRollback.service.snapshot(SESSION_ID)).record(world.manifest.artifactId).manifest.status).toBe(
      'draft',
    );
    const committed = reopenInvestigationHarness(sessionPath, {
      onPersistBoundary: (boundary) => {
        if (boundary === 'replace:index') throw new Error('fault:replace-index');
      },
    });
    await expect(
      async () =>
        await committed.service.writeRecord(SESSION_ID, () => ({
          kind: 'world_state',
          mission: 'debugger',
          title: 'v2',
          summary: 'must roll forward',
          record: baselineWorld('ws-txn-contract'),
          supersedes: world.manifest.artifactId,
        })),
    ).rejects.toThrow(/fault:replace-index|INVESTIGATION_/);
    const afterForward = reopenInvestigationHarness(sessionPath);
    expect((await afterForward.service.snapshot(SESSION_ID)).record(world.manifest.artifactId).manifest.status).toBe(
      'superseded',
    );
    expect((await afterForward.service.snapshot(SESSION_ID)).list()).toHaveLength(2);
    const serviceSource = readRepo('src/main/investigation/InvestigationArtifactService.ts');
    expect(serviceSource).toMatch(/commitInvestigationTxn/);
    expect(serviceSource).toMatch(/recoverInvestigationTxn/);
    expect(serviceSource).not.toMatch(/this\.writeArtifact\(/);
    const txnSource = readRepo('src/main/investigation/investigationTxn.ts');
    expect(txnSource).toMatch(/INVESTIGATION_TXN_COMMIT/);
    expect(txnSource).toMatch(/commitInvestigationTxn/);
    expect(txnSource).toMatch(/recoverInvestigationTxn/);
  });

  it('investigation.contract.txn.degraded-not-empty', async () => {
    expect.hasAssertions();
    const { sessionPath, service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-deg-contract'));
    expect((await service.snapshot(SESSION_ID)).list()).not.toEqual([]);
    const root = path.join(sessionPath, INVESTIGATION_TXN_DIR);
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, INVESTIGATION_TXN_COMMIT), '{not-json', 'utf8');
    writeFileSync(path.join(root, INVESTIGATION_TXN_JOURNAL), '{also-bad', 'utf8');
    const restarted = reopenInvestigationHarness(sessionPath);
    await expect(async () => (await restarted.service.snapshot(SESSION_ID)).list()).rejects.toThrow(
      /INVESTIGATION_DEGRADED/,
    );
    expect((await restarted.service.snapshot(SESSION_ID)).projection()).toEqual({ artifacts: [], storeDegraded: true });
    unlinkSync(path.join(root, INVESTIGATION_TXN_COMMIT));
    writeFileSync(path.join(root, INVESTIGATION_TXN_JOURNAL), '{not-json', 'utf8');
    const journalOnly = reopenInvestigationHarness(sessionPath);
    await expect(async () => (await journalOnly.service.snapshot(SESSION_ID)).list()).rejects.toThrow(
      /INVESTIGATION_DEGRADED/,
    );
    expect((await journalOnly.service.snapshot(SESSION_ID)).projection().storeDegraded).toBe(true);
    expect((await journalOnly.service.snapshot(SESSION_ID)).projection().artifacts).toEqual([]);
    const rail = readRepo('src/renderer/features/right-rail/SessionRightRail.tsx');
    expect(rail).toMatch(/storeDegraded\s*\?\s*t\('control\.rightRail\.artifacts\.storeDegraded'\)/);
    expect(rail).toMatch(/control\.rightRail\.artifacts\.empty/);
    let listed: unknown = 'empty-disguise';
    try {
      listed = (await journalOnly.service.snapshot(SESSION_ID)).list();
    } catch (error) {
      expect(error).toBeInstanceOf(InvestigationError);
      expect((error as InvestigationError).code).toBe('INVESTIGATION_DEGRADED');
    }
    expect(listed).toBe('empty-disguise');
    const task = readRepo('src/main/agent-runtime/tasks/TaskRegistry.ts');
    const profile = readRepo('src/shared/types/agentManifest.ts');
    const message = readRepo('src/shared/types/conversation.ts');
    for (const source of [task, profile, message]) {
      expect(source).not.toMatch(/INVESTIGATION_DEGRADED|rdc\.investigation\.v1/);
    }
  });

  it('investigation.contract.mission.completion', async () => {
    expect.hasAssertions();
    expect(MISSION_KNOWLEDGE_COORDINATOR_SKILL_IDS).toHaveLength(26);
    expect(GENERAL_SKILL_IDS).toHaveLength(10);
    expect(CANONICAL_SKILL_IDS).toHaveLength(36);
    const runner = readRepo('src/main/agent-runtime/orchestration/AgentTurnRunner.ts');
    const conversation = readRepo('src/main/conversation/ConversationTurnRunner.ts');
    expect(runner).toMatch(/validateCompletion/);
    expect(conversation).not.toMatch(/validateCompletion/);
    expect(conversation).toMatch(/completionReceipt/);
    expect(readRepo('src/main/agent-runtime/interactions/applyDeclaredHandoff.ts')).toMatch(/applyDeclaredHandoff/);
    expect(readRepo('src/main/sessions/run/ExecutionOfferStore.ts')).toMatch(/execution-offer\.json/);
    expect(
      await enforceMissionTurnCompletion({
        profileId: 'general',
        sessionId: SESSION_ID,
        finalAnswerText: 'done',
      }),
    ).toBeUndefined();
    for (const mission of ['debugger', 'analyzer', 'optimizer'] as const) {
      const { service } = createInvestigationHarness();
      await writeDraft(service, 'world_state', baselineWorld(), { mission });
      await writeDraft(
        service,
        'checkpoint',
        sampleCheckpoint({
          checkpointId: `cp-${mission}-contract`,
          currentWorldStateId: 'ws-baseline',
        }),
        { mission },
      );
      await expect(
        async () =>
          await assertMissionTurnCompletion({
            profileId: mission,
            completionContract: 'investigation-report',
            investigationMission: mission,
            sessionId: SESSION_ID,
            finalAnswerText: 'output_register report.md',
            service,
          }),
      ).rejects.toThrow(MissionCompletionError);
      const empty = createInvestigationHarness();
      await writeDraft(empty.service, 'world_state', baselineWorld(), { mission });
      await expect(
        async () =>
          await assertMissionTurnCompletion({
            profileId: mission,
            completionContract: 'investigation-report',
            investigationMission: mission,
            sessionId: SESSION_ID,
            finalAnswerText: 'final without checkpoint',
            service: empty.service,
          }),
      ).rejects.toThrow(/missing_checkpoint|missing_report|MISSION_COMPLETION_DENIED/);
    }
    expect(isAllowedMissionCompletionStatus('verified')).toBe(true);
    expect(isAllowedMissionCompletionStatus('Pending')).toBe(false);
    expect(isAllowedMissionCompletionStatus('Partially')).toBe(false);
    const { resolver, service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld(), { mission: 'analyzer' });
    await writeDraft(
      service,
      'checkpoint',
      sampleCheckpoint({
        checkpointId: 'cp-analyzer-one-layer',
        currentWorldStateId: 'ws-baseline',
      }),
      { mission: 'analyzer' },
    );
    const ev = await writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver)), {
      mission: 'analyzer',
    });
    const observed = await writeDraft(service, 'claim', observedClaim('ws-baseline', 'claim-one-layer'), {
      mission: 'analyzer',
    });
    const report = await writeReadyReport(service, {
      mission: 'analyzer',
      source: observed,
      claimIds: ['claim-one-layer'],
    });
    await expect(
      (async () =>
        await assertMissionTurnCompletion({
          profileId: 'analyzer',
          completionContract: 'investigation-report',
          investigationMission: 'analyzer',
          sessionId: SESSION_ID,
          finalAnswerText: `${report.manifest.artifactId} ${report.contentHash}`,
          evidenceRefs: [{ uri: report.contentUri, hash: report.contentHash }],
          independentReviews: [
            [
              { uri: observed.contentUri, hash: observed.contentHash },
              { uri: ev.contentUri, hash: ev.contentHash },
            ],
          ],
          service,
        }))(),
    ).resolves.not.toThrow();
    expect(
      isSkillVisibleToProfile('debugger', 'rdc-tool-shell', ['general', 'debugger', 'analyzer', 'optimizer']),
    ).toBe(true);
    expect(isSkillVisibleToProfile('debugger', 'debugger-rdc-tools', ['debugger', 'general'])).toBe(true);
    expect(isSkillVisibleToProfile('debugger', 'optimizer-rdc-tools', ['optimizer', 'general'])).toBe(false);
    expect(isSkillVisibleToProfile('debugger', 'optimizer-rdc-tools')).toBe(true);
    expect(isSkillVisibleToProfile('general', 'rdc-tool-shell', ['general', 'debugger', 'analyzer', 'optimizer'])).toBe(
      true,
    );
    // This integration case commits multiple fsync-backed investigation transactions.
  }, 30_000);
});
