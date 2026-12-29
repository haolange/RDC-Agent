import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { isSkillVisibleToProfile } from '@shared/constants/canonicalSkills';
import { PromptPlanBuilder } from '../agent-runtime/prompt/PromptPlanBuilder';
import { parseAgentMarkdownStrict } from '../settings/agent-manifests/agentManifestParse';
import { appPathService } from '../runtime/AppPathService';
vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }));
vi.mock('../tools/resolveConfiguredShell', () => ({
  resolveConfiguredShell: () => {
    throw new Error('Offline fixed environment');
  },
}));
vi.mock('../sessions/store/sessionStores', () => ({ sessionContextStore: { readSessionShellCwd: () => null } }));
const model = 'offline-fixture';
const headSources = new Map<string, string>();
let headSkillFiles: string[] | undefined;
let baselineHead: string;
function source(file: string, version: 'before' | 'after'): string {
  return version === 'after'
    ? readFileSync(file, 'utf8')
    : (headSources.get(file) ??
        headSources
          .set(file, execFileSync('git', ['show', baselineHead + ':' + file], { encoding: 'utf8' }))
          .get(file)!);
}
function plan(version: 'before' | 'after', id: string, extra: (version: 'before' | 'after') => string[] = () => []) {
  const profileFile = 'resources/agent-runtime/agents/' + id + '.agent.md';
  // Both samples use the same runtime tools below. Parse historical prose and preload choices
  // with today's tool declaration so a retired tool token cannot invalidate the comparison.
  const markdown = source(profileFile, version);
  const profile = parseAgentMarkdownStrict(
    version === 'before'
      ? markdown.replace(
          /^tools:.*(?:\r?\n[ \t]+- .*)*/m,
          source(profileFile, 'after').match(/^tools:.*(?:\r?\n[ \t]+- .*)*/m)![0],
        )
      : markdown,
    path.resolve(profileFile),
    id,
    '2026-09-09',
    true,
  );
  if (!profile.ok) throw new Error(profile.reason);
  const files =
    version === 'before'
      ? (headSkillFiles ??= execFileSync(
          'git',
          ['ls-tree', '-r', '--name-only', baselineHead, 'resources/agent-runtime/skills'],
          { encoding: 'utf8' },
        )
          .trim()
          .split('\n')
          .filter((file) => file.endsWith('/SKILL.md')))
      : readdirSync('resources/agent-runtime/skills').map((id) => 'resources/agent-runtime/skills/' + id + '/SKILL.md');
  const catalog = files.map((file) => {
    const parsed = source(file, version).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)!;
    const metadata = parseYaml(parsed[1]) as { name: string; description: string; audience?: string[] };
    return {
      id: file.split('/').at(-2)!,
      name: metadata.name,
      description: metadata.description,
      allowedTools: [],
      scope: 'builtin' as const,
      sourcePath: file,
      sourceHash: version,
      effectiveStatus: 'effective' as const,
      instructions: parsed[2],
      audience: metadata.audience,
    };
  });
  // The catalog a profile sees at runtime: skills whose declared audience names another profile stay out of it.
  const visible = catalog.filter((skill) => isSkillVisibleToProfile(id, skill.id, skill.audience));
  const ids = new Set([...profile.definition.skills, ...extra(version)]);
  const preloaded = visible.filter((skill) => ids.has(skill.id));
  return new PromptPlanBuilder().build({
    profile: profile.definition,
    scopedInstructions: { sources: [], totalBytes: 0, diagnostics: [] },
    preloadedSkills: preloaded,
    skillCatalog: visible,
    tools: ['read_file', 'search', 'shell', 'plan_artifact', 'skill_read', 'artifact_read'],
    workDir: 'C:/qa/inline-code',
    routeCapability: {
      providerId: 'deepseek',
      modelId: model,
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
        compatibilityGroup: 'comparison',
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
    currentDate: '2026-09-09',
    timeZone: 'Asia/Shanghai',
  });
}

/** The methods each version's Mission execution handoff actually preloads into General. */
const executionSkills =
  (mission: 'debugger' | 'analyzer' | 'optimizer') =>
  (version: 'before' | 'after'): string[] => {
    const file = 'resources/agent-runtime/agents/' + mission + '.agent.md';
    const profile = parseAgentMarkdownStrict(source(file, version), path.resolve(file), mission, '2026-09-09', true);
    if (!profile.ok) throw new Error(profile.reason);
    return profile.definition.handoffs?.find((handoff) => handoff.agent === 'general')?.requiredSkillIds ?? [];
  };

/**
 * Each Agent's assembled system prompt has a byte ceiling: method text may grow or shrink freely under it, and the
 * ceiling is raised by hand, with the reason in the commit message, only when an Agent deliberately takes on more.
 */
const budgets = JSON.parse(readFileSync('scripts/fidelity/instruction-budgets.json', 'utf8')) as {
  note: string;
  budgets: Record<string, number>;
};

describe('offline complete PromptPlan comparison', () => {
  it(
    'measures identical task settings with HEAD core/profile/catalog/methods versus working tree, no provider',
    { timeout: 30000 },
    () => {
      headSources.clear();
      headSkillFiles = undefined;
      baselineHead = execFileSync('git', ['rev-parse', process.env.RDC_AGENT_OFFLINE_COST_BASE ?? 'HEAD'], {
        encoding: 'utf8',
      }).trim();
      const root = mkdtempSync(path.join(tmpdir(), 'rdc-prompt-cost-'));
      mkdirSync(path.join(root, 'prompts'));
      for (const file of ['identity-collaboration.md', 'agent-loop.md', 'tool-evidence.md', 'completion.md'])
        writeFileSync(path.join(root, 'prompts', file), source('resources/agent-runtime/prompts/' + file, 'before'));
      const rootSpy = vi.spyOn(appPathService, 'getBuiltinAgentRuntimeRoot');
      try {
        const cases = [
          { task: '聊天问答', budget: 'general', id: 'general' },
          { task: 'Debugger 规划', budget: 'debugger-planning', id: 'debugger' },
          { task: 'Analyzer 规划', budget: 'analyzer-planning', id: 'analyzer' },
          { task: 'Optimizer 规划', budget: 'optimizer-planning', id: 'optimizer' },
          {
            task: 'Debugger 调查执行',
            budget: 'debugger-execution',
            id: 'general',
            extra: executionSkills('debugger'),
          },
          {
            task: 'Analyzer 调查执行',
            budget: 'analyzer-execution',
            id: 'general',
            extra: executionSkills('analyzer'),
          },
          {
            task: 'Optimizer 调查执行',
            budget: 'optimizer-execution',
            id: 'general',
            extra: executionSkills('optimizer'),
          },
          { task: 'Verifier 独立审查', budget: 'verifier', id: 'verifier' },
          { task: 'Reporter 成文', budget: 'reporter', id: 'reporter' },
        ];
        expect(Object.keys(budgets.budgets).sort()).toEqual(cases.map((test) => test.budget).sort());
        const rows = cases.map((test) => {
          rootSpy.mockReturnValue(root);
          const before = plan('before', test.id, test.extra);
          rootSpy.mockReturnValue(path.resolve('resources/agent-runtime'));
          const after = plan('after', test.id, test.extra);
          expect(after.segments.some((segment) => segment.kind === 'skill-catalog')).toBe(true);
          expect(after.segments.some((segment) => segment.kind === 'tool-capability')).toBe(true);
          if (test.id === 'general' && !test.extra) {
            const resident = after.segments
              .filter((segment) => ['core-contract', 'agent-profile', 'preloaded-skill'].includes(segment.kind))
              .map((segment) => segment.content)
              .join('\n');
            expect(resident).not.toMatch(/RDC|RenderDoc|Checkpoint/);
            expect(resident).toContain('执行获批的 Mission 计划时');
            expect(resident).toContain('必需的工作、独立审查、相关 Challenge 和现场恢复都闭合后才声明 completed');
          }
          expect(Buffer.byteLength(after.systemPrompt), `${test.task} exceeds its prompt budget`).toBeLessThanOrEqual(
            budgets.budgets[test.budget]!,
          );
          return {
            ...test,
            beforeBytes: Buffer.byteLength(before.systemPrompt),
            afterBytes: Buffer.byteLength(after.systemPrompt),
            beforeChars: before.systemPrompt.length,
            afterChars: after.systemPrompt.length,
            deltaChars: after.systemPrompt.length - before.systemPrompt.length,
            beforeEstimatedTokens: before.totalTokenEstimate,
            afterEstimatedTokens: after.totalTokenEstimate,
            segments: after.segments.map((segment) => ({ id: segment.id, chars: segment.content.length })),
          };
        });
        const report = {
          baseline: baselineHead,
          note: 'The baseline is HEAD unless RDC_AGENT_OFFLINE_COST_BASE names another commit. Full system PromptPlan with identical tools and empty external context; estimates are not billed tokens. No LLM requests.',
          rows,
        };
        console.info(JSON.stringify(report));
        if (process.env.RDC_AGENT_OFFLINE_COST_OUTPUT)
          writeFileSync(process.env.RDC_AGENT_OFFLINE_COST_OUTPUT, JSON.stringify(report, null, 2));
      } finally {
        rootSpy.mockRestore();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
