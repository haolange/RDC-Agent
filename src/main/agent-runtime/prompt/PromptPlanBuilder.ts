import fs from 'fs';
import path from 'path';
import { charsToTokens } from '@shared/utils/tokens';
import { generateEventId } from '@shared/utils/id';
import { appPathService } from '../../runtime/AppPathService';
import { hashScopedResource } from '../../runtime/ScopedResourceResolver';
import { currentHost } from '../../platform/host';
import { resolveSkillCatalogBudget } from '../capabilities/SkillCatalogBudget';
import { formatShellInterpreterLabel } from '../../runtime/ShellResolver';
import { resolveConfiguredShell } from '../../tools/resolveConfiguredShell';
import { sessionContextStore } from '../../sessions/store/sessionStores';
import { resolveAgentMaxTurns } from '../agent/ExecutionLimits';
import { applyRequestPlanFacts } from './RequestPlanFacts';
import type { PromptPlan, PromptSegment, ResourceScope, SkillMetadata } from '@shared/types/gpuRuntime';
import type { EffectiveAgentProfile, SkillLoadResult } from '../../settings/agent-manifests/agentRuntimeTypes';
import type { ScopedInstructionResolution } from '../../runtime/scopedResourceTypes';
import type { ExecutionOffer } from '../../sessions/run/executionOffer';
import type { AgentPermissionSettings } from '@shared/types/settings';
import type { RequestPlan } from '@shared/types/providerCapability';
import type { AgentRouteCapability } from '@shared/types/agentRuntime';
import type { AgentManifestDefinition } from '@shared/types/agentManifest';

const CORE_FILES = ['identity-collaboration.md', 'agent-loop.md', 'tool-evidence.md', 'completion.md'];

export interface PromptPlanInput {
  /** Prefer EffectiveAgentProfile so provenance.scope is marked correctly. */
  profile: EffectiveAgentProfile | (AgentManifestDefinition & { provenance?: EffectiveAgentProfile['provenance'] });
  /** Resolved profile snapshot, not a promise about a future turn's policy or remaining budget. */
  profileCatalog?: readonly Pick<AgentManifestDefinition, 'id' | 'enabled' | 'maxTurns' | 'investigationWrites'>[];
  scopedInstructions: ScopedInstructionResolution;
  preloadedSkills: SkillLoadResult[];
  skillCatalog: SkillMetadata[];
  tools: string[];
  workDir: string;
  sessionId?: string | null;
  /** Main-process verified offer bound to this recipient and the approved plan. */
  approvedExecutionOffer?: ExecutionOffer | null;
  routeCapability: AgentRouteCapability;
  /** Execution callers supply their resolved plan; offline prompt-cost builds have no provider request. */
  requestPlan?: RequestPlan;
  permissionConstraints: Omit<AgentPermissionSettings, 'mode'>;
  currentDate: string;
  timeZone: string;
  contextWindowTokens?: number;
  /** Volatile extra segments (e.g. Delegation Capsule). Appended after runtime-fact. */
  extraSegments?: PromptSegment[];
}

function resolveProfileProvenance(profile: PromptPlanInput['profile']): {
  scope: ResourceScope;
  sourcePath: string;
  sourceHash: string;
} {
  if (profile.provenance) {
    return {
      scope: profile.provenance.scope,
      sourcePath: profile.provenance.sourcePath,
      sourceHash: profile.provenance.sourceHash,
    };
  }
  return {
    scope: 'user',
    sourcePath: profile.filePath,
    sourceHash: hashScopedResource(profile),
  };
}

export class PromptPlanBuilder {
  private coreRoot(): string {
    return path.join(appPathService.getBuiltinAgentRuntimeRoot(), 'prompts');
  }

  build(input: PromptPlanInput): PromptPlan {
    const diagnostics = [...input.scopedInstructions.diagnostics];
    const segments: PromptSegment[] = [];
    const push = (
      segment: Omit<PromptSegment, 'precedence' | 'tokenEstimate' | 'stability'> & {
        stability?: PromptSegment['stability'];
      },
    ) => {
      const content = segment.content.trim();
      if (!content) return;
      segments.push({
        ...segment,
        content,
        stability: segment.stability ?? 'stable',
        precedence: segments.length,
        tokenEstimate: charsToTokens(content.length),
      });
    };

    for (const fileName of CORE_FILES) {
      const sourcePath = path.join(this.coreRoot(), fileName);
      const content = fs.readFileSync(sourcePath, 'utf8');
      push({
        id: `core:${fileName}`,
        kind: 'core-contract',
        scope: 'builtin',
        sourcePath,
        sourceHash: hashScopedResource(content),
        content,
      });
    }

    const effectiveTools = input.routeCapability.toolCallingMode === 'native-structured' ? input.tools : [];
    const fileRouting = buildFileToolRouting(effectiveTools);
    push({
      id: 'core:file-tool-routing',
      kind: 'core-contract',
      scope: 'builtin',
      sourcePath: 'runtime:file-tool-routing',
      sourceHash: hashScopedResource(fileRouting),
      content: fileRouting,
    });

    const profileContent = [
      `# Effective Agent Profile`,
      `Name: ${input.profile.name}`,
      `Description: ${input.profile.description}`,
      `Declared handoffs (main-resolved profile metadata): ${JSON.stringify(input.profile.handoffs.map(({ agent, label, requiredSkillIds }) => ({ agent, label, requiredSkillIds })))}`,
      'requiredSkillIds are explicit preparation obligations of that recipient only. Methods used as knowledge remain discoverable and readable with skill_read; do not turn every relevant method into a Task preload requirement.',
      input.profile.instructions,
    ]
      .filter(Boolean)
      .join('\n\n');
    const provenance = resolveProfileProvenance(input.profile);
    push({
      id: `agent:${input.profile.id}`,
      kind: 'agent-profile',
      scope: provenance.scope,
      sourcePath: provenance.sourcePath,
      sourceHash: provenance.sourceHash,
      content: profileContent,
    });

    input.scopedInstructions.sources.forEach((source) =>
      push({
        id: source.id,
        kind: 'scoped-instruction',
        scope: source.scope,
        sourcePath: source.sourcePath,
        sourceHash: source.sourceHash,
        content: `# Scoped Instructions · ${source.scope}\n\n${source.content}`,
      }),
    );

    input.preloadedSkills.forEach((skill) =>
      push({
        id: `skill:${skill.id}`,
        kind: 'preloaded-skill',
        scope: skill.scope,
        sourcePath: skill.sourcePath,
        sourceHash: skill.sourceHash,
        content: `# Preloaded Skill · ${skill.name}\n\n${skill.instructions}`,
      }),
    );

    // Progressive Skill 索引：非空 catalog 一律注入；预算仅按窗口缩放。
    const catalogBudget = resolveSkillCatalogBudget({
      skillCatalogCount: input.skillCatalog.length,
      ...(input.contextWindowTokens !== undefined ? { contextWindowTokens: input.contextWindowTokens } : {}),
    });
    if (catalogBudget.includeSkillCatalog) {
      const catalogLimitChars = catalogBudget.catalogCharBudget;
      const catalogLines: string[] = ['# Available Skills', 'Use `skill_read` to load a skill not already preloaded.'];
      for (const skill of input.skillCatalog) {
        const line = `- ${skill.id}: ${skill.description} [${skill.scope}]`;
        if (catalogLines.join('\n').length + line.length + 1 > catalogLimitChars) {
          diagnostics.push({
            code: 'skills.catalog.truncated',
            severity: 'warning',
            message: `Skill metadata catalog exceeded ${catalogLimitChars} characters.`,
          });
          break;
        }
        catalogLines.push(line);
      }
      push({
        id: 'skills:catalog',
        kind: 'skill-catalog',
        scope: 'runtime',
        sourcePath: 'runtime://skills/catalog',
        sourceHash: hashScopedResource(catalogLines),
        content: catalogLines.join('\n'),
      });
    }

    const effectiveToolContent = buildEffectiveToolContent(effectiveTools);
    push({
      id: 'runtime:tools',
      kind: 'tool-capability',
      scope: 'runtime',
      sourcePath: 'runtime://tools/effective',
      sourceHash: hashScopedResource(effectiveTools),
      content: effectiveToolContent,
    });

    const permission = input.permissionConstraints;
    const runtimeFactsContent = [
      '# Runtime Facts',
      `Agent id: ${input.profile.id}`,
      `Model route: ${input.routeCapability.providerId}/${input.routeCapability.modelId}`,
      `Tool calling: ${input.routeCapability.toolCallingMode}`,
      `Tool calling evidence: ${input.routeCapability.toolCallingEvidence}`,
      `Vision input: ${input.routeCapability.visionInputMode}`,
      `Structured output: ${input.routeCapability.structuredOutputMode}`,
      ...(input.routeCapability.structuredOutputMode === 'prompt-fallback'
        ? [
            'When a structured response is requested, follow the requested schema in the prompt; no native structured-output contract is available.',
          ]
        : []),
      `Project root: ${input.workDir || '(none)'}`,
      `Host OS: ${currentHost().platform}`,
      `Shell: ${resolvePromptShellLabel()}`,
      `Shell cwd: ${resolvePromptShellCwd(input.sessionId, input.workDir)}`,
      'Permission mode is controlled live by the host; runtime permission context applies to future tool admission.',
      `Additional readable roots: ${permission.readableRoots.join(', ') || '(none)'}`,
      `Additional writable roots: ${permission.writableRoots.join(', ') || '(none)'}`,
      `Current date: ${input.currentDate}`,
      `Time zone: ${input.timeZone}`,
    ].join('\n');
    push({
      id: 'runtime:facts',
      kind: 'runtime-fact',
      scope: 'runtime',
      sourcePath: 'runtime://facts',
      sourceHash: hashScopedResource(runtimeFactsContent),
      stability: 'volatile',
      content: runtimeFactsContent,
    });

    const profileLimits = buildProfileLimitsContent(input.profile, input.profileCatalog ?? []);
    push({
      id: 'runtime:profile-limits',
      kind: 'runtime-fact',
      scope: 'runtime',
      stability: 'volatile',
      sourcePath: 'runtime://profiles/loop-ceilings',
      sourceHash: hashScopedResource(profileLimits),
      content: profileLimits,
    });

    if (input.approvedExecutionOffer) {
      const offer = input.approvedExecutionOffer;
      const offerFact = approvedExecutionOfferFact(offer);
      push({
        id: 'runtime:approved-execution-offer',
        kind: 'runtime-fact',
        scope: 'runtime',
        sourcePath: 'runtime://execution-offer/approved',
        sourceHash: hashScopedResource(offerFact),
        stability: 'volatile',
        content: offerFact,
      });
    }

    for (const extra of input.extraSegments ?? []) {
      const content = extra.content.trim();
      if (!content) continue;
      segments.push({
        ...extra,
        content,
        stability: 'volatile',
        precedence: segments.length,
        tokenEstimate: extra.tokenEstimate || charsToTokens(content.length),
      });
    }

    const plan = composePromptPlan(segments, diagnostics);
    return input.requestPlan ? applyRequestPlanFacts(plan, input.requestPlan) : plan;
  }
}

function composePromptPlan(
  segments: PromptSegment[],
  diagnostics: PromptPlan['diagnostics'],
  id = generateEventId('prompt-plan'),
): PromptPlan {
  const systemPrompt = segments.map((segment) => segment.content).join('\n\n');
  const stableSegments = segments.filter((segment) => segment.stability === 'stable');
  const firstVolatileIndex = segments.findIndex((segment) => segment.stability === 'volatile');
  if (firstVolatileIndex >= 0 && segments.slice(firstVolatileIndex).some((segment) => segment.stability === 'stable')) {
    throw new Error('PromptPlan stable segments must form one contiguous prefix.');
  }
  const stablePrefix = {
    fingerprint: hashScopedResource(
      stableSegments.map((segment) => ({
        id: segment.id,
        sourceHash: segment.sourceHash,
        content: segment.content,
      })),
    ),
    segmentIds: stableSegments.map((segment) => segment.id),
    sourceHashes: stableSegments.map((segment) => segment.sourceHash),
    tokenEstimate: stableSegments.reduce((sum, segment) => sum + segment.tokenEstimate, 0),
    volatileSegmentIds: segments.filter((segment) => segment.stability === 'volatile').map((segment) => segment.id),
  };
  return {
    id,
    segments,
    systemPrompt,
    totalTokenEstimate: segments.reduce((sum, segment) => sum + segment.tokenEstimate, 0),
    stablePrefix,
    diagnostics,
  };
}

/** Finalize the tool surface after Skill, route, host and delegation restrictions are known. */
export function applyEffectiveTools(plan: PromptPlan, names: string[]): PromptPlan {
  const segments = plan.segments
    .map((segment) => {
      if (segment.id !== 'runtime:tools' && segment.id !== 'core:file-tool-routing') return segment;
      const routing = segment.id === 'core:file-tool-routing';
      const content = routing ? buildFileToolRouting(names) : buildEffectiveToolContent(names);
      return {
        ...segment,
        content,
        sourceHash: hashScopedResource(routing ? content : names),
        tokenEstimate: charsToTokens(content.length),
      };
    })
    .filter((segment) => segment.content)
    .map((segment, precedence) => ({ ...segment, precedence }));
  return composePromptPlan(segments, plan.diagnostics, plan.id);
}

/** Every enabled profile's loop ceiling and delegated record kinds, so a plan assigns work a profile can perform. */
function buildProfileLimitsContent(
  profile: PromptPlanInput['profile'],
  profileCatalog: NonNullable<PromptPlanInput['profileCatalog']>,
): string {
  const catalog = new Map(profileCatalog.filter((entry) => entry.enabled).map((entry) => [entry.id, entry]));
  catalog.set(profile.id, profile);
  return [
    '# Profile Loop Ceilings',
    'These are known enabled profile ceilings at this snapshot, not a future execution reservation. A future turn must resolve its own tighter policy and Task/Capsule limits. delegatedInvestigationWrites lists the investigation record kinds a profile may write when delegated; assign each record to a profile that lists its kind.',
    ...[...catalog.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((entry) =>
        JSON.stringify({
          agentId: entry.id,
          ordinaryProviderLoopCeiling: resolveAgentMaxTurns(undefined, entry.maxTurns) ?? null,
          source: entry.maxTurns == null ? 'not-configured' : 'profile',
          delegatedInvestigationWrites: entry.investigationWrites ?? [],
        }),
      ),
    'Unlisted profiles are unknown. These facts grant no delegation, tools, permissions or extra provider requests.',
  ].join('\n');
}

function resolvePromptShellLabel(): string {
  try {
    const resolved = resolveConfiguredShell();
    return `${formatShellInterpreterLabel(resolved.kind)} ${resolved.version}`.trim();
  } catch {
    return 'unavailable';
  }
}

function resolvePromptShellCwd(sessionId: string | null | undefined, workDir: string): string {
  if (sessionId) {
    try {
      const persisted = sessionContextStore.readSessionShellCwd(sessionId);
      if (persisted) return persisted;
    } catch {
      /* session may not exist yet */
    }
  }
  return workDir || '(none)';
}

export const promptPlanBuilder = new PromptPlanBuilder();

export function approvedExecutionOfferFact(offer: ExecutionOffer): string {
  return [
    '# Approved Execution Offer',
    'The main process verified that this execution offer matches the currently approved frozen plan for this agent.',
    `Offer ID: ${JSON.stringify(offer.offerId)}`,
    `Source agent ID: ${JSON.stringify(offer.sourceAgentId)}`,
    `Recipient agent ID: ${JSON.stringify(offer.targetAgentId)}`,
    `Required preloaded Skill IDs: ${JSON.stringify(offer.requiredSkillIds)}`,
    `Frozen plan URI: ${JSON.stringify(offer.plan.uri)}`,
    `Frozen plan SHA-256: ${JSON.stringify(offer.plan.hash.replace(/^sha256:/, ''))}`,
    `Plan approved at (Unix epoch milliseconds): ${offer.approvedAt}`,
    `Plan approved at (UTC): ${new Date(offer.approvedAt).toISOString()}`,
    'This is the persisted main-process approval time. Handoff, subsequent turns, retries and restarts do not reset it or renew a plan budget.',
    'Plan review is complete. Earlier source-agent messages about submitting or awaiting approval belong to the planning phase.',
    'After a derived context checkpoint is installed, reread this exact frozen plan once for that checkpoint and compare its obligations with actual Task and evidence state; a summary omitting a step does not establish that it was completed.',
    'Check the current runtime identity against the frozen plan before acting. This fact grants no tools, permissions, or device access.',
  ].join('\n');
}

const FILE_IO_TOOLS = ['read_file', 'grep', 'glob', 'edit_file', 'write_file'] as const;

/** How file I/O routes through the effective file tools; empty when the turn has none of them. */
function buildFileToolRouting(tools: readonly string[]): string {
  const toolSet = new Set(tools);
  const fileTools = FILE_IO_TOOLS.filter((tool) => toolSet.has(tool));
  if (fileTools.length === 0) return '';
  const lines = [`Use ${fileTools.join(' / ')} for file I/O.`];
  if (toolSet.has('read_file') && (toolSet.has('edit_file') || toolSet.has('write_file')))
    lines.push(
      'Before editing or overwriting an existing file, successfully read_file the same realpath in this session; after restart read again.',
    );
  if (toolSet.has('shell')) lines.push('File I/O through shell.command is denied.');
  return lines.join(' ');
}

function buildEffectiveToolContent(tools: readonly string[]): string {
  const lines = tools.length
    ? ['# Effective Tools', ...tools.map((tool) => `- ${tool}`)]
    : [
        '# Effective Tools',
        'No runtime tools are available for this turn.',
        'Do not imitate tool calls in text. If the user asks for an unavailable tool, state the capability mismatch once; do not search for or retry that tool unless the effective tool set changes.',
      ];
  const toolSet = new Set(tools);
  const readableTasks = toolSet.has('task_list') || toolSet.has('task_get');
  const mutableTasks = toolSet.has('task_create') || toolSet.has('task_update') || toolSet.has('task_stop');

  if (toolSet.has('tool_script')) {
    lines.push(
      '',
      '## Scripted tool calls',
      'Use tool_script for several dependent calls, for filtering or aggregating large results, and for loops over events or resources: print or return only what you need. Call the tool directly for a single call, or when each result needs your judgement before the next step.',
    );
  }

  if (mutableTasks) {
    lines.push(
      '',
      '## Tasks capability',
      'Tasks are writable in this turn. Create, update, inspect, list, or stop Tasks only through the effective task tools shown above.',
      'Create the full multi-step list in one task_create call. Do not create Tasks one by one.',
      'Creation leaves Tasks pending. Start direct work with task_update(taskId, status=in_progress), do the work, then settle with task_update(taskId, result). Respect dependencies.',
      'Use Tasks only for work whose dependencies or progress are worth tracking; chat, questions, single-step and trivial work need none. Keep Task status truthful; blocked requires a statusReason.',
    );
    if (toolSet.has('task_create') && toolSet.has('task_update'))
      lines.push(
        'For prerequisites among Tasks created in the same batch, use the returned IDs with task_update(addBlockedBy) before starting work or submitting a plan; descriptions alone do not establish dependencies. If a Task independently reviews another, also update its executionRequirements.independentOfTaskIds with the returned source IDs while preserving its mode, profile and required Skills; a prerequisite alone does not bind independence.',
        "Set executionRequirements.requiredSkillIds only when an explicit contract or the Task's actual preparation needs that method preloaded, and give the reason in the Task description; a useful method is not a hard requirement. The runtime only compares these requirements with the actual preparation: it cannot add methods, reopen a turn or grant authority. When they exceed what the work needs, revise that Task's executionRequirements alone with task_update before work starts.",
      );
    if (toolSet.has('subagent'))
      lines.push(
        'For delegated work, pass taskId to subagent in wait or background mode. The runner starts and settles the Task. Without taskId, no Task changes.',
        'Changing status to pending does not release an active execution. Inspect and honestly settle a mistaken direct execution before delegating; never wait for your own direct execution as if it were a child.',
      );
  } else if (readableTasks) {
    lines.push(
      '',
      '## Tasks capability',
      'Tasks are read-only in this turn. You may inspect Tasks with task_list/task_get, but you cannot create, update, or stop them.',
      'Use a profile whose effective tools include task mutations when Tasks must change.',
    );
  }
  if (mutableTasks || readableTasks) {
    lines.push(
      'When you mention a Task to the user, use its number (#3 in tool output is Task 3), never its internal ID.',
    );
  } else {
    lines.push('', '## Tasks capability', 'No Tasks tools are available in this turn.');
  }

  if (toolSet.has('tool_search')) {
    lines.push(
      '',
      '## Tool discovery authority',
      'tool_search searches only this effective tool set; it cannot reveal or activate tools denied by the Agent profile, policy, or runtime.',
      'An authoritative no-match must not be repeated until the effective tool set fingerprint changes.',
    );
  }
  return lines.join('\n');
}
