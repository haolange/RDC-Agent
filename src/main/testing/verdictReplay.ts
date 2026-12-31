/**
 * Runtime verdict replay: the tool calls a session recorded as errors, judged again by the current admission, Skill
 * narrowing, policy, argument schema, permission policy and GPU catalog checks, without a model or a live turn. A
 * recorded verdict that comes out differently is a change the current code makes to that session.
 *
 * Only id, tool name, error code and counts leave this module; arguments and result text stay in the session.
 */
import fs from 'node:fs';
import path from 'node:path';
import { agentAccessCeiling, type AgentAccessCeiling } from '@shared/types/agentManifest';
import { errorCodeOf } from '@shared/errors/appError';
import { SessionContextTurnEntrySchema } from '../sessions/store/storageSchema';
import { agentManifestService } from '../settings/agent-manifests/AgentManifestService';
import { agentRuntimeConfigService } from '../settings/agent-manifests/AgentRuntimeConfigService';
import { settingsService } from '../settings/settings-core/SettingsService';
import { appPathService } from '../runtime/AppPathService';
import { lookupProjectById } from '../settings/settings-core/projectRegistryLookup';
import { toolToDefinition } from '../agent-runtime/agent/AgentTool';
import { recordedFailureCode } from '../runtime/toolFailure';
import { toolValidator } from '../agent-runtime/core/ToolValidator';
import { scopedMemoryStores } from '../agent-runtime/memory/MemoryStore';
import { compileEffectivePolicy, isToolDeniedByPolicy } from '../agent-runtime/permissions/PolicyCompiler';
import { agentPermissionPolicyService } from '../agent-runtime/permissions/AgentPermissionPolicy';
import { createBackgroundSubagentService } from '../agent-runtime/orchestration/BackgroundSubagentService';
import { McpConnectionCoordinator } from '../agent-runtime/orchestration/McpConnectionCoordinator';
import { PromptPlanForTurn } from '../agent-runtime/orchestration/PromptPlanForTurn';
import { RuntimeToolAssembly } from '../agent-runtime/orchestration/RuntimeToolAssembly';
import {
  combineActiveSkillAllowlists,
  isSkillNarrowingExempt,
  isToolAllowedByFrozenAllowlist,
  normalizeToolName,
  resolveAgentToolAllowlistFromDefinition,
} from '../agent-runtime/orchestration/RuntimeToolPolicy';
import { SubagentRunner } from '../agent-runtime/orchestration/SubagentRunner';
import { resolveGpuToolCapabilities } from '../gpu-tool/GpuToolCapabilities';
import { validateGpuArguments } from '../gpu-tool/GpuOperationPolicy';
import type { AgentTool } from '../agent-runtime/agent/AgentTool';
import type { CompiledPolicy } from '../agent-runtime/permissions/PolicyCompiler';
import type { Message, ToolResultMessage } from '../agent-runtime/core/types';
import type { AgentRole } from '@shared/types/agent';

/** One recorded tool call whose result was an error. */
export interface RecordedCall {
  turnId: string;
  agentId: string;
  callId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  code: string;
}

/** What the host decides about a call: run it, ask first, refuse it, or nothing it can decide offline. */
export type ReplayOutcome = 'allowed' | 'needs-approval' | 'denied' | 'not-replayable' | 'environment-missing';

export interface ReplayVerdict {
  outcome: ReplayOutcome;
  code?: string;
}

export interface ReplayRow {
  turnId: string;
  callId: string;
  toolName: string;
  recorded: string;
  /** `verdict` was a host decision the replay re-judges; `execution` failed while the tool ran. */
  recordedKind: 'verdict' | 'not-replayable' | 'execution';
  replay: ReplayVerdict;
  changed: boolean | null;
}

export interface ReplayReport {
  sessionDir: string;
  turns: number;
  rows: ReplayRow[];
  counts: Record<
    'calls' | 'verdicts' | 'changed' | 'unchanged' | 'notReplayable' | 'execution' | 'environment',
    number
  >;
}

/** GPU catalog operations by name, with the input schema each validates its arguments against. */
export type GpuCatalog = ReadonlyMap<string, Record<string, unknown>>;

/** Host decisions the replay re-judges, by the code the recorded result carries. */
const VERDICT_CODES = new Set([
  'TOOL_NOT_ALLOWED',
  'SKILL_TOOL_DENIED',
  'POLICY_DENIED',
  'TOOL_SCHEMA_VIOLATION',
  'TOOL_ARGUMENTS_INVALID',
  'ACCESS_CEILING_DENIED',
  'FILE_WRITE_PROTECTED',
  'TOOL_PERMISSION_DENIED',
  'AUTO_REVIEW_DENIED',
  'USER_DENIED',
  'APPROVAL_REQUIRED',
  'SHELL_FILE_TOOL_BYPASS',
  'GPU_VIA_COMMAND_DENIED',
  'GPU_PERMISSION_UNREGISTERED',
  'PERMISSION_CONSTRAINTS_MISSING',
]);

/** Denials given on a call the host itself only asks about: they stand while the call still needs an answer. */
const ANSWERED_DENIALS = new Set(['TOOL_PERMISSION_DENIED', 'AUTO_REVIEW_DENIED', 'USER_DENIED', 'APPROVAL_REQUIRED']);

/** Host decisions that depend on state a session directory does not hold: leases, receipts, budgets, live turns. */
const NOT_REPLAYABLE_PREFIXES = [
  'HOOK_DENIED',
  'TOOL_CANCELLED',
  'GPU_EXECUTION_DENIED',
  'GPU_CONTEXT_QUARANTINED',
  'GPU_RESTORE_UNCONFIRMED',
  'POLICY_LIMIT_EXCEEDED',
  'TOOL_GROUP_NOT_STARTED',
  'PERMISSION_ADMISSION_STALE',
  'PERMISSION_REVIEW_',
  'MISSION_COMPLETION_DENIED',
  'TURN_COMPLETION_INVALID',
  'TASK_',
  'CLOSING_REVIEW_',
  'SUBAGENT_DELEGATE_DENIED',
  'DELEGATION_',
  'BACKGROUND_REQUIRES_TASK',
];

const recordedKindOf = (code: string): ReplayRow['recordedKind'] =>
  VERDICT_CODES.has(code)
    ? 'verdict'
    : NOT_REPLAYABLE_PREFIXES.some((prefix) => code.startsWith(prefix))
      ? 'not-replayable'
      : 'execution';

/** The session's turns from session-context.jsonl, each line checked as the store checks it. */
export function readRecordedCalls(sessionDir: string, allTurns: boolean): { calls: RecordedCall[]; turns: number } {
  const lines = fs
    .readFileSync(path.join(sessionDir, 'session-context.jsonl'), 'utf8')
    .split('\n')
    .filter((line) => line.trim());
  const entries = lines.map((line) => SessionContextTurnEntrySchema.parse(JSON.parse(line)));
  const selected = allTurns ? entries : entries.slice(-1);
  const calls: RecordedCall[] = [];
  for (const entry of selected) {
    const results = new Map<string, ToolResultMessage>();
    for (const message of entry.messages as Message[])
      if (message.role === 'toolResult') results.set(message.toolCallId, message);
    for (const message of entry.messages as Message[]) {
      if (message.role !== 'assistant') continue;
      for (const block of message.content) {
        if (block.type !== 'toolCall') continue;
        const result = results.get(block.id);
        const code = result && recordedFailureCode(result);
        if (!code) continue;
        calls.push({
          turnId: entry.turnId,
          agentId: entry.agentId,
          callId: block.id,
          toolName: block.name,
          arguments: block.arguments,
          code,
        });
      }
    }
  }
  return { calls, turns: selected.length };
}

/** GPU Tool's spec/tool_catalog.json: each operation's name and input schema. */
export function readGpuCatalog(file: string): GpuCatalog {
  const catalog = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    tools: { name: string; input_schema: Record<string, unknown> }[];
  };
  return new Map(catalog.tools.map((tool) => [tool.name, tool.input_schema]));
}

/** One Agent as the current code and settings would freeze it: tools, Skill narrowing and ceiling. */
interface AgentReplayScope {
  allowlist: string[];
  skillAllowlist: Set<string> | null;
  tools: Map<string, AgentTool>;
  accessCeiling: AgentAccessCeiling;
}

export interface ReplayEnvironment {
  projectRoot: string | null;
  policy: CompiledPolicy;
  gpuCatalog: GpuCatalog | null;
  scopeFor(agentId: string): AgentReplayScope | null;
}

/** The current code's view of a session: its project root, policy and a per-Agent scope compiled on first use. */
export function createReplayEnvironment(input: {
  sessionDir: string;
  projectRoot?: string | null;
  gpuCatalog?: GpuCatalog | null;
}): ReplayEnvironment {
  const session = JSON.parse(fs.readFileSync(path.join(input.sessionDir, 'session.json'), 'utf8')) as {
    projectId?: unknown;
  };
  const registered = typeof session.projectId === 'string' ? lookupProjectById(session.projectId)?.rootPath : null;
  const projectRoot = input.projectRoot ?? registered ?? null;
  const assembly = createToolAssembly();
  const profiles = agentManifestService.getEffectiveProfiles(
    appPathService.getRuntimePaths(),
    projectRoot ?? undefined,
  );
  const scopes = new Map<string, AgentReplayScope | null>();
  const scopeFor = (agentId: string): AgentReplayScope | null => {
    if (scopes.has(agentId)) return scopes.get(agentId)!;
    const profile = profiles.find((candidate) => candidate.id === agentId && candidate.enabled);
    let scope: AgentReplayScope | null = null;
    if (profile) {
      const accessCeiling = agentAccessCeiling(profile);
      const allowlist = resolveAgentToolAllowlistFromDefinition(agentId as AgentRole, profile.tools, accessCeiling);
      const skills = profile.skills.flatMap((skillId) => {
        const skill = agentRuntimeConfigService.loadSkill(skillId, projectRoot ?? undefined, agentId);
        return skill ? [skill.allowedTools] : [];
      });
      const narrowed = combineActiveSkillAllowlists(allowlist, skills);
      const { toolMap } = assembly.resolveRuntimeTools(
        agentId as AgentRole,
        allowlist,
        null,
        null,
        null,
        projectRoot,
        null,
        {
          accessCeiling,
          gpuCapabilities: profile.tools.includes('gpu')
            ? resolveGpuToolCapabilities({
                agentId,
                accessCeiling,
                delegated: false,
                lease: 'owned',
                orchestratorOnly: false,
                captureScope: true,
              })
            : null,
        },
      );
      scope = { allowlist, skillAllowlist: narrowed ? new Set(narrowed) : null, tools: toolMap, accessCeiling };
    }
    scopes.set(agentId, scope);
    return scope;
  };
  return { projectRoot, policy: compileEffectivePolicy(projectRoot), gpuCatalog: input.gpuCatalog ?? null, scopeFor };
}

/** The tool set the runtime builds, without a live turn: nothing here is executed. */
function createToolAssembly(): RuntimeToolAssembly {
  const activeTurns = { getActiveTurn: () => null };
  const subagents = new SubagentRunner({ prompts: new PromptPlanForTurn(), activeTurns });
  return new RuntimeToolAssembly({
    mcp: new McpConnectionCoordinator(),
    activeTurns,
    memory: scopedMemoryStores,
    subagentTools: subagents,
    backgroundTools: createBackgroundSubagentService(subagents),
  });
}

const denied = (code: string): ReplayVerdict => ({ outcome: 'denied', code });

/** The current checks on one call, in the order the runtime applies them. */
export function replayCall(call: RecordedCall, environment: ReplayEnvironment): ReplayVerdict {
  const scope = environment.scopeFor(call.agentId);
  if (!scope) return { outcome: 'environment-missing', code: 'AGENT_PROFILE_UNAVAILABLE' };
  const toolName = normalizeToolName(call.toolName);
  if (call.toolName.startsWith('mcp__') && !scope.tools.has(toolName))
    return { outcome: 'environment-missing', code: 'MCP_SERVER_OFFLINE' };
  const tool = scope.tools.get(toolName);
  if (!isToolAllowedByFrozenAllowlist(call.toolName, call.agentId as AgentRole, scope.allowlist) || !tool)
    return denied('TOOL_NOT_ALLOWED');
  if (scope.skillAllowlist && !isSkillNarrowingExempt(toolName) && !scope.skillAllowlist.has(toolName))
    return denied('SKILL_TOOL_DENIED');
  if (isToolDeniedByPolicy(environment.policy, toolName)) return denied('POLICY_DENIED');
  try {
    toolValidator.validate(toolToDefinition(tool), call.arguments);
  } catch (error) {
    return denied(errorCodeOf(error) ?? 'TOOL_SCHEMA_VIOLATION');
  }
  if (toolName === 'gpu' && typeof call.arguments.operation === 'string') {
    if (!environment.gpuCatalog) return { outcome: 'environment-missing', code: 'GPU_CATALOG' };
    const schema = environment.gpuCatalog.get(call.arguments.operation);
    if (!schema) return denied('TOOL_ARGUMENTS_INVALID');
    try {
      validateGpuArguments(call.arguments.args, schema);
    } catch {
      return denied('TOOL_ARGUMENTS_INVALID');
    }
  }
  // The catalog can validate a request, but the session does not record the live turn's grant.
  if (toolName === 'gpu') return { outcome: 'not-replayable', code: 'GPU_EXECUTION_DENIED' };
  return permissionVerdict(call, tool, scope, environment);
}

function permissionVerdict(
  call: RecordedCall,
  tool: AgentTool,
  scope: AgentReplayScope,
  environment: ReplayEnvironment,
): ReplayVerdict {
  if (environment.projectRoot && !fs.existsSync(environment.projectRoot))
    return { outcome: 'environment-missing', code: 'PROJECT_ROOT' };
  const { mode, ...permissionConstraints } = settingsService.snapshot().user.agentRuntime.permissions;
  try {
    const decision = agentPermissionPolicyService.evaluate({
      tool,
      toolCall: { id: call.callId, name: call.toolName, arguments: call.arguments },
      accessCeiling: scope.accessCeiling,
      projectRootPath: environment.projectRoot,
      permissionConstraints,
      permissionState: { mode, revision: 0 },
      compiledPolicy: environment.policy,
      effectiveToolNames: [...scope.tools.keys()],
    });
    if (decision.action === 'allow') return { outcome: 'allowed' };
    if (decision.action === 'deny') return denied(decision.code ?? 'TOOL_PERMISSION_DENIED');
    return { outcome: 'needs-approval', code: decision.action };
  } catch (error) {
    return { outcome: 'environment-missing', code: errorCodeOf(error) ?? 'PERMISSION_EVALUATION' };
  }
}

/**
 * Whether the current verdict differs from the recorded one. A denial the person or the reviewer gave is unchanged
 * while the call still needs approval; it changed once the host allows or refuses it on its own.
 */
function compare(recorded: string, replay: ReplayVerdict): boolean {
  if (replay.outcome === 'needs-approval') return !ANSWERED_DENIALS.has(recorded);
  return replay.outcome !== 'denied' || replay.code !== recorded;
}

export function replaySession(input: {
  sessionDir: string;
  allTurns?: boolean;
  projectRoot?: string | null;
  gpuCatalog?: GpuCatalog | null;
}): ReplayReport {
  const { calls, turns } = readRecordedCalls(input.sessionDir, input.allTurns === true);
  const environment = createReplayEnvironment(input);
  const counts: ReplayReport['counts'] = {
    calls: calls.length,
    verdicts: 0,
    changed: 0,
    unchanged: 0,
    notReplayable: 0,
    execution: 0,
    environment: 0,
  };
  const rows = calls.map((call): ReplayRow => {
    const recordedKind = recordedKindOf(call.code);
    const base = { turnId: call.turnId, callId: call.callId, toolName: call.toolName, recorded: call.code };
    if (recordedKind === 'not-replayable') {
      counts.notReplayable += 1;
      return { ...base, recordedKind, replay: { outcome: 'not-replayable' }, changed: null };
    }
    const replay = replayCall(call, environment);
    if (replay.outcome === 'environment-missing') {
      counts.environment += 1;
      return { ...base, recordedKind, replay, changed: null };
    }
    if (recordedKind === 'execution') {
      counts.execution += 1;
      return { ...base, recordedKind, replay, changed: null };
    }
    counts.verdicts += 1;
    const changed = compare(call.code, replay);
    counts[changed ? 'changed' : 'unchanged'] += 1;
    return { ...base, recordedKind, replay, changed };
  });
  return { sessionDir: input.sessionDir, turns, rows, counts };
}
