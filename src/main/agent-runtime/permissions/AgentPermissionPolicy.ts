import * as path from 'path';
import { ceilingAllowsAccess } from '@shared/constants/toolAccess';
import { BUILTIN_AGENT_TOOL_ID_SET } from '@shared/constants/agentToolTokens';
import { agentAccessCeiling, type AgentAccessCeiling } from '@shared/types/agentManifest';
import { AppError } from '@shared/errors/appError';
import { expandHomePath } from '../../platform/paths';
import { defaultShellKind } from '../../platform/shell';
import { agentToolAccess, toolMayRequireApproval } from '../agent/AgentTool';
import { matchShellHardDeny } from '../tools/primitives/shellHardDeny';
import { resolveConfiguredShell } from '../../tools/resolveConfiguredShell';
import { isWithinRootAllowingAliases } from '../../runtime/toolFiles';
import { safeResolvePath } from '../../runtime/toolFiles';
import { fileOperationBoundary } from '../../runtime/FileOperationBoundary';
import { gpuArtifactStoreHash } from '../../runtime/gpuArtifactStore';
import { matchShellFileToolBypass, type ShellCommandGuard } from './shellFileToolBypass';
import { matchesDeniedCommandPrefix, shellCommandRiskAnalyzer } from './ShellCommandRiskAnalyzer';
import { isToolDeniedByPolicy, resolvePolicyApprovalFloor } from './PolicyCompiler';
import { networkHostOf } from './NetworkHostGrants';
import type { ErrorCode } from '@shared/errors/errorCodes';
import type { AgentPermissionMode, AgentPermissionSettings } from '@shared/types/settings';
import type { CompiledPolicy, PolicyApprovalFloor } from './PolicyCompiler';
import type { AgentTool, ToolExecutionContext } from '../agent/AgentTool';
import type { ToolCall } from '@shared/types/tool';
import type { RuntimePermissionState } from '@shared/types/runtimePermission';
import type { ShellKind } from '../../runtime/ShellResolver';

/**
 * Agent permission risk classifier for tool / shell calls.
 *
 * This is NOT a security boundary. Hard deny lists, OS permissions, Electron
 * sandbox, and IPC schema validation provide enforcement; this service only
 * classifies risk and routes allow / ask_user / auto_review / deny decisions.
 */
export type AgentPermissionDecisionAction = 'allow' | 'ask_user' | 'auto_review' | 'deny';

export interface AgentPermissionDecision {
  action: AgentPermissionDecisionAction;
  /** The registered code a refusal carries. */
  code?: ErrorCode;
  reason?: string;
  risk: 'low' | 'medium' | 'high';
  temporaryPathRoots: string[];
  /** Domain operation for audit and execution, never an additional policy key. */
  operation?: string;
  /** An intervention or capture lifecycle step must pass its domain adapter in every mode. */
  requiresHostChecks?: boolean;
  /** Run under the resource claim after permission revision has been checked. */
  recheckHostFacts?: () => void;
  gpuOverwriteFiles?: ToolExecutionContext['gpuOverwriteFiles'];
  gpuProtectedPaths?: readonly string[];
  gpuAuthorized?: ToolExecutionContext['gpuAuthorized'];
  /** The host a user approval of this call lets the session reach from then on. */
  sessionHost?: string;
  /** The command line a capture operation asks to start on this host; shell deny rules apply to it. */
  hostCommand?: string;
  /** A refusal about what the call says, not about authority: it reaches the model as this error, not a denial. */
  argumentError?: Error;
}

interface GpuPermissionGuards {
  preflight: (input: AgentPermissionDecisionInput, baseline: AgentPermissionDecision) => AgentPermissionDecision;
  checkCommand: ShellCommandGuard;
}

let gpuGuards: GpuPermissionGuards | undefined;

export function registerGpuPermissionGuards(guards: GpuPermissionGuards): void {
  gpuGuards = guards;
}

export interface AgentPermissionDecisionInput {
  executionContext?: ToolExecutionContext;
  /** Actual tools available to this executor after frozen skill intersection. */
  effectiveToolNames?: readonly string[];
  tool: AgentTool;
  toolCall: ToolCall;
  /** Frozen profile ceiling. Full access mode cannot exceed it. */
  accessCeiling?: AgentAccessCeiling;
  /** 当前激活项目根目录；权限边界以它为准，回退固定 User Scope。 */
  projectRootPath?: string | null;
  /** Frozen constraints, explicitly supplied by the prepared plan. */
  permissionConstraints: Omit<AgentPermissionSettings, 'mode'>;
  permissionState: RuntimePermissionState;
  /** Hosts the user let this session reach from an earlier approval card. */
  grantedNetworkHosts?: ReadonlySet<string>;
  /** Turn 冻结的 CompiledPolicy；缺省视为空策略。 */
  compiledPolicy?: CompiledPolicy;
  /** The current session's own folders (attachments, artifacts); readable by read-only file tools only. */
  sessionReadRoots?: readonly string[];
  /**
   * Frozen plan knowledge read roots. Merged only into tools that declare read effects.
   * Never written into persisted permissionConstraints.readableRoots.
   */
  knowledgeReadRoots?: readonly string[];
}

const WINDOWS_ROUTINE_COMMAND_PREFIXES = ['dir', 'ls', 'get-childitem', 'get-location', 'pwd', 'echo', 'write-output'];

const POSIX_ROUTINE_COMMAND_PREFIXES = ['ls', 'pwd', 'echo', 'which', 'where'];
const DANGEROUS_COMMAND_PATTERNS = [
  /\brm\b/i,
  /\brmdir\b/i,
  /\bdel\b/i,
  /\berase\b/i,
  /\bmove\b/i,
  /\bcopy\b/i,
  /\bren\b/i,
  /\brename\b/i,
  /\bset-content\b/i,
  /\badd-content\b/i,
  /\bremove-item\b/i,
  /\binvoke-webrequest\b/i,
  /\bcurl\b/i,
  /\bwget\b/i,
  /\bssh\b/i,
  /\bscp\b/i,
  /\bformat\b/i,
  /\bshutdown\b/i,
  /\breg\b/i,
  />\s*[^&|]/,
  />>/,
];

function normalizeToolName(name: string): string {
  return name.trim().toLowerCase().replace(/[.-]/g, '_');
}

function resolveConfiguredRoot(value: string): string {
  return path.resolve(expandHomePath(value));
}

/** Without an open project there is no workspace: relative paths resolve where the tool would, and count as external. */
function resolveToolTarget(value: string, workspaceRoot: string | null): string {
  const expanded = expandHomePath(value);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(workspaceRoot ?? process.cwd(), expanded);
}

function isWithinRoot(target: string, root: string): boolean {
  if (root === '*') return true;
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isInsideWorkspace(target: string, workspaceRoot: string | null): boolean {
  return workspaceRoot !== null && isWithinRoot(target, workspaceRoot);
}

function extractStringArg(toolCall: ToolCall, key: string): string {
  const value = toolCall.arguments[key];
  return typeof value === 'string' ? value.trim() : '';
}

function inferPathTargetFromGlobPattern(pattern: string): string {
  const expanded = expandHomePath(pattern);
  if (!path.isAbsolute(expanded)) return '';
  const wildcardIndex = expanded.search(/[*?{[]/);
  if (wildcardIndex < 0) return expanded;
  const sepIndex = Math.max(expanded.lastIndexOf('/', wildcardIndex), expanded.lastIndexOf('\\', wildcardIndex));
  return sepIndex > 0 ? expanded.slice(0, sepIndex) : path.parse(expanded).root;
}

function argumentAt(toolCall: ToolCall, key: string): string {
  let value: unknown = toolCall.arguments;
  for (const segment of key.split('.')) {
    value =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)[segment]
        : undefined;
  }
  return typeof value === 'string' ? value.trim() : '';
}

/** Filesystem targets named by the tool's declared effects; a glob prefix counts only when no location is given. */
function effectTargets(tool: AgentTool, toolCall: ToolCall): { reads: string[]; writes: string[] } {
  const effects = tool.effects;
  const reads = (effects?.reads ?? []).map((key) => argumentAt(toolCall, key)).filter(Boolean);
  const writes = (effects?.writes ?? []).map((key) => argumentAt(toolCall, key)).filter(Boolean);
  if (reads.length === 0 && effects?.readPattern) {
    const patternTarget = inferPathTargetFromGlobPattern(argumentAt(toolCall, effects.readPattern));
    if (patternTarget) reads.push(patternTarget);
  }
  return { reads, writes };
}

function declaresReads(tool: AgentTool): boolean {
  return Boolean(tool.effects?.reads?.length || tool.effects?.readPattern);
}

/**
 * Capture inputs, Git metadata and canonical knowledge are never generic write targets in any
 * mode; protected configuration and credential paths need specific approval even under full access.
 */
function classifyWriteTargets(
  writes: readonly string[],
  workspaceRoot: string | null,
  context?: ToolExecutionContext,
): { denied: AgentPermissionDecision } | { protectedTarget: boolean } {
  let protectedTarget = false;
  for (const target of writes) {
    let resolved = resolveToolTarget(target, workspaceRoot);
    if (workspaceRoot && isInsideWorkspace(resolved, workspaceRoot)) {
      try {
        resolved = safeResolvePath(target, workspaceRoot, context);
      } catch (error) {
        return {
          denied:
            error instanceof AppError
              ? denied(error.code, error.detail)
              : denied('TOOL_PERMISSION_DENIED', error instanceof Error ? error.message : String(error)),
        };
      }
    }
    const boundary = fileOperationBoundary(resolved);
    if (boundary.readOnly) return { denied: denied('FILE_WRITE_PROTECTED', boundary.reason) };
    protectedTarget ||= boundary.protected;
  }
  return { protectedTarget };
}

const POWERSHELL_PROVIDER_DRIVE = /^(?:alias|cert|env|function|hkcu|hklm|variable|wsman):/iu;
const DRIVE_PATH = /^[a-z]:/iu;

/**
 * A routine command may name only workspace paths. Each token (and each `name=value` part) is classified on its own:
 * home references, `..`, PowerShell provider drives (`Env:`, `HKLM:`), and absolute, drive-root, drive-relative or UNC
 * paths outside the workspace make the command external. Mentioning the workspace elsewhere in the command does not
 * excuse another token.
 */
function commandUsesExternalPath(command: string, workspaceRoot: string): boolean {
  const workspace = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/u, '').toLowerCase();
  return command
    .split(/[\s;|&]+/u)
    .flatMap((token) => token.split('='))
    .some((raw) => {
      const token = raw.replace(/\\/g, '/');
      if (!token) return false;
      if (token.startsWith('~') || token.split('/').includes('..') || POWERSHELL_PROVIDER_DRIVE.test(token))
        return true;
      if (!token.startsWith('/') && !DRIVE_PATH.test(token)) return false;
      const target = token.replace(/\/+$/u, '').toLowerCase();
      return target !== workspace && !target.startsWith(`${workspace}/`);
    });
}

function isCommandDeniedByRule(command: string, permissions: AgentPermissionSettings): boolean {
  if (!command.trim()) return false;
  return permissions.deniedCommandPrefixes.some((prefix) => matchesDeniedCommandPrefix(command, prefix));
}

function isCommandAllowedByRule(command: string, permissions: AgentPermissionSettings): boolean {
  return (
    simpleCommandSegments(command)?.every((segment) =>
      permissions.allowedCommandPrefixes.some((prefix) => matchesDeniedCommandPrefix(segment, prefix)),
    ) ?? false
  );
}

function routineCommandPrefixes(): string[] {
  const kind = resolveShellKind();
  return kind === 'pwsh' || kind === 'windows-powershell'
    ? WINDOWS_ROUTINE_COMMAND_PREFIXES
    : POSIX_ROUTINE_COMMAND_PREFIXES;
}

function isRoutineCommand(command: string, permissions: AgentPermissionSettings): boolean {
  if (isCommandAllowedByRule(command, permissions)) return true;
  return (
    simpleCommandSegments(command)?.every((segment) =>
      routineCommandPrefixes().some((prefix) => matchesDeniedCommandPrefix(segment, prefix)),
    ) ?? false
  );
}

/** Only statically simple chains qualify for rule-based allow. Opaque syntax is reviewed. */
function simpleCommandSegments(command: string): string[] | null {
  if (
    /["'`$(){}<>\\]/.test(command) ||
    /\r|\|&|(^|[^&])&([^&]|$)|--(?:output|ext-diff|textconv|exec-path)/i.test(command)
  )
    return null;
  const segments = command.split(/&&|\|\||[;|\n]/).map((segment) => segment.trim());
  return segments.length && segments.every(Boolean) ? segments : null;
}

function resolveShellKind(): ShellKind {
  try {
    return resolveConfiguredShell().kind;
  } catch {
    return defaultShellKind();
  }
}

function isDangerousCommand(command: string): boolean {
  return DANGEROUS_COMMAND_PATTERNS.some((pattern) => pattern.test(command));
}

function classifyShellCommand(
  command: string,
  mode: AgentPermissionMode,
  customRules: AgentPermissionSettings,
  workspaceRoot: string | null,
): AgentPermissionDecision {
  if (!command) return denied('SHELL_INPUT_INVALID', 'Shell command is empty.');
  if (isCommandAllowedByRule(command, customRules)) {
    return { action: 'allow', risk: 'low', temporaryPathRoots: [] };
  }
  const analysis = shellCommandRiskAnalyzer.analyze(command);
  if (analysis.risk === 'high' || isDangerousCommand(command)) {
    return request(mode, `Shell command requires review: ${command}`, 'high');
  }
  if (!workspaceRoot) {
    return request(mode, `No project is open, so the shell has no workspace to run within: ${command}`, 'medium');
  }
  if (commandUsesExternalPath(command, workspaceRoot)) {
    return request(mode, `Shell command references paths outside the workspace: ${command}`, 'medium');
  }
  if (isRoutineCommand(command, customRules)) {
    return { action: 'allow', risk: 'low', temporaryPathRoots: [] };
  }
  return request(mode, `Shell command is not in the routine command set: ${command}`, 'medium');
}

/** A program an operation starts is refused by the same command rules as a shell command. */
function applyCommandRules(
  decision: AgentPermissionDecision,
  permissions: AgentPermissionSettings,
): AgentPermissionDecision {
  if (decision.action === 'deny' || decision.hostCommand === undefined) return decision;
  const hardDeny = matchShellHardDeny(decision.hostCommand, resolveShellKind());
  if (hardDeny) return denied('TOOL_PERMISSION_DENIED', `Shell command hard-denied (matched "${hardDeny}").`);
  if (permissions.mode === 'custom' && isCommandDeniedByRule(decision.hostCommand, permissions))
    return denied('POLICY_DENIED', 'Custom policy denied this command prefix (word-boundary match).');
  return decision;
}

/** A refusal: the registered code that names it, and the sentence that says what to do instead. */
function denied(code: ErrorCode, reason: string): AgentPermissionDecision {
  return { action: 'deny', code, reason, risk: 'high', temporaryPathRoots: [] };
}

/** Decision strength lattice: allow < auto_review < ask_user < deny. */
const DECISION_STRENGTH: Record<AgentPermissionDecisionAction, number> = {
  allow: 0,
  auto_review: 1,
  ask_user: 2,
  deny: 3,
};

function applyFloor(
  decision: AgentPermissionDecision,
  floor: PolicyApprovalFloor,
  name: string,
): AgentPermissionDecision {
  if (floor === 'none' || decision.action === 'deny') return decision;
  const action = floor === 'user' ? 'ask_user' : 'auto_review';
  if (DECISION_STRENGTH[action] < DECISION_STRENGTH[decision.action]) return decision;
  if (floor === 'auto_review') return { ...decision, action };
  return {
    ...decision,
    action,
    reason: [`Policy requires approval for ${name}.`, decision.reason].filter(Boolean).join(' '),
  };
}

function applyPolicyFloor(
  input: AgentPermissionDecisionInput,
  baseline: AgentPermissionDecision,
): AgentPermissionDecision {
  const policy = input.compiledPolicy;
  if (!policy) return baseline;
  const name = input.tool.name;
  return applyFloor(baseline, resolvePolicyApprovalFloor(policy, name, input.tool.permissionHint), name);
}

/** One ceiling and one approval class for every call on the assembled instance. */
function captureBaseline(input: AgentPermissionDecisionInput, ceiling: AgentAccessCeiling): AgentPermissionDecision {
  const access = agentToolAccess(input.tool);
  if (access !== 'observe' && ceiling !== 'full')
    return denied('GPU_EXECUTION_DENIED', 'Replay control and execution require a full access ceiling.');
  const mode = input.permissionState.mode;
  const decision: AgentPermissionDecision = {
    action:
      access === 'observe' || mode === 'full-access' ? 'allow' : mode === 'auto-review' ? 'auto_review' : 'ask_user',
    risk: access === 'observe' ? 'low' : 'medium',
    reason: 'GPU tool access: ' + access + '.',
    temporaryPathRoots: [],
  };
  return applyPolicyFloor(input, decision);
}

/**
 * A destination the model chooses can carry session data to any host; a fixed public service cannot, so only the first
 * reaches here. Only modes that ask per host can reuse the session grant.
 */
function networkDecision(input: AgentPermissionDecisionInput, mode: AgentPermissionMode): AgentPermissionDecision {
  const host = networkHostOf(input.tool, input.toolCall.arguments);
  if ((mode === 'default' || mode === 'custom') && host && input.grantedNetworkHosts?.has(host))
    return {
      action: 'allow',
      risk: 'low',
      reason: `${host} was approved earlier in this session.`,
      temporaryPathRoots: [],
    };
  const decision = request(
    mode,
    `Network tool "${input.toolCall.name}" requires approval in the current permission mode.`,
    'medium',
  );
  return host && decision.action === 'ask_user' ? { ...decision, sessionHost: host } : decision;
}

function request(
  mode: AgentPermissionMode,
  reason: string,
  risk: AgentPermissionDecision['risk'],
  temporaryPathRoots: string[] = [],
): AgentPermissionDecision {
  if (mode === 'auto-review') {
    return { action: 'auto_review', reason, risk, temporaryPathRoots };
  }
  return { action: 'ask_user', reason, risk, temporaryPathRoots };
}

export class AgentPermissionPolicyService {
  /**
   * Classify tool-call risk and return an allow / ask / review / deny decision.
   * Risk classifier only — callers must not treat this as a sandbox.
   * Final action = max(baseline, policy approval floor) on allow<auto_review<ask_user<deny.
   */
  evaluate(input: AgentPermissionDecisionInput): AgentPermissionDecision {
    const permissions = { ...input.permissionConstraints, mode: input.permissionState.mode };
    const mode = permissions.mode;
    const toolName = normalizeToolName(input.toolCall.name);
    const workspaceRoot = input.projectRootPath ? path.resolve(input.projectRootPath) : null;

    const ceiling = agentAccessCeiling({ accessCeiling: input.accessCeiling });
    if (!toolName.endsWith('*') && !ceilingAllowsAccess(ceiling, agentToolAccess(input.tool))) {
      return denied(
        'ACCESS_CEILING_DENIED',
        `tool "${input.toolCall.name}" exceeds the ${ceiling} ceiling. Full access cannot bypass.`,
      );
    }

    if (
      !BUILTIN_AGENT_TOOL_ID_SET.has(toolName) &&
      !(toolName.startsWith('mcp__') && input.effectiveToolNames?.includes(input.toolCall.name))
    )
      return denied('TOOL_PERMISSION_DENIED', `Tool "${input.toolCall.name}" has no registered permission contract.`);

    // Tool behaviour comes from the tool's declared spec, never from its name.
    const { spec } = input.tool;
    if (input.compiledPolicy && isToolDeniedByPolicy(input.compiledPolicy, input.tool.name))
      return denied('POLICY_DENIED', 'Policy deniedTools blocked ' + input.tool.name + '.');
    if (spec.capture) {
      if (!gpuGuards) return denied('GPU_PERMISSION_UNREGISTERED', 'GPU execution guards are unavailable.');
      const baseline = captureBaseline(input, ceiling);
      if (baseline.action === 'deny') return baseline;
      return applyCommandRules(gpuGuards.preflight(input, baseline), permissions);
    }

    // Catastrophic shell patterns are hard-denied in every mode, including full-access.
    if (spec.shellCommand) {
      const command = extractStringArg(input.toolCall, spec.shellCommand);
      const hardDeny = matchShellHardDeny(command, resolveShellKind());
      if (hardDeny) {
        return denied('TOOL_PERMISSION_DENIED', `Shell command hard-denied (matched "${hardDeny}").`);
      }
      const bypass = matchShellFileToolBypass(
        command,
        resolveShellKind(),
        input.effectiveToolNames ?? [],
        gpuGuards?.checkCommand,
      );
      if (bypass) return denied(bypass.code, bypass.reason);
    }

    const baseline = this.evaluateBaseline(input, permissions, mode, workspaceRoot);
    // The review model judges what it can see whole: a host program's text, or an outbound request's URL.
    const modelReviewable = !!spec.shellCommand || !!spec.hostCode || !!input.tool.effects?.network?.url;
    if (baseline.action === 'auto_review' && baseline.risk !== 'low' && !modelReviewable) baseline.action = 'ask_user';
    return applyPolicyFloor(input, baseline);
  }

  private evaluateBaseline(
    input: AgentPermissionDecisionInput,
    permissions: AgentPermissionSettings,
    mode: AgentPermissionMode,
    workspaceRoot: string | null,
  ): AgentPermissionDecision {
    const { reads, writes } = effectTargets(input.tool, input.toolCall);
    const writeClass = classifyWriteTargets(writes, workspaceRoot, input.executionContext);
    if ('denied' in writeClass) return writeClass.denied;
    if (mode === 'full-access') {
      return writeClass.protectedTarget
        ? {
            action: 'ask_user',
            reason:
              'Protected configuration or credential-related write requires specific authorization, including under full access.',
            risk: 'high',
            temporaryPathRoots: ['*'],
          }
        : { action: 'allow', risk: 'low', temporaryPathRoots: ['*'] };
    }

    const customRules =
      mode === 'custom'
        ? permissions
        : {
            ...permissions,
            readableRoots: [],
            writableRoots: [],
            allowedCommandPrefixes: [],
            deniedCommandPrefixes: [],
          };
    const commandArgument = input.tool.spec.shellCommand;
    if (commandArgument && isCommandDeniedByRule(extractStringArg(input.toolCall, commandArgument), customRules)) {
      return denied('POLICY_DENIED', 'Custom policy denied this command prefix (word-boundary match).');
    }

    const configuredWritableRoots = customRules.writableRoots.map(resolveConfiguredRoot);
    const knowledgeReadRoots =
      input.tool.spec.knowledgeRoots === 'read-access'
        ? (input.knowledgeReadRoots ?? []).map((root) => path.resolve(root))
        : [];
    const readRoots = [
      ...customRules.readableRoots.map(resolveConfiguredRoot),
      ...(input.sessionReadRoots ?? []).map((root) => path.resolve(root)),
    ];

    if (
      declaresReads(input.tool) &&
      writes.length === 0 &&
      !input.tool.effects?.writes?.length &&
      !toolMayRequireApproval(input.tool)
    ) {
      return this.evaluateReadBaseline(input, mode, workspaceRoot, reads, readRoots, knowledgeReadRoots);
    }

    if (commandArgument)
      return classifyShellCommand(extractStringArg(input.toolCall, commandArgument), mode, customRules, workspaceRoot);

    if (
      input.tool.effects?.writes?.length ||
      input.tool.permissionHint === 'mutation' ||
      input.tool.permissionHint === 'destructive'
    ) {
      const targets = [...reads, ...writes].map((target) => resolveToolTarget(target, workspaceRoot));
      const externalTargets = targets.filter((target) => !isInsideWorkspace(target, workspaceRoot));
      if (input.tool.effects?.writes?.length && externalTargets.length === 0 && targets.length > 0) {
        return writeClass.protectedTarget
          ? request(
              mode,
              `Tool "${input.toolCall.name}" writes protected configuration or credential-related paths and requires specific authorization.`,
              'high',
            )
          : request(
              mode,
              `Tool "${input.toolCall.name}" changes workspace files; runtime read-before-edit and path checks remain enforced.`,
              input.tool.permissionHint === 'destructive' ? 'high' : 'low',
            );
      }
      if (mode === 'custom' && externalTargets.length > 0) {
        const allowedTargets = externalTargets.filter((target) =>
          configuredWritableRoots.some((root) => isWithinRoot(target, root)),
        );
        if (allowedTargets.length === externalTargets.length && !writeClass.protectedTarget) {
          return { action: 'allow', risk: 'medium', temporaryPathRoots: allowedTargets };
        }
      }
      return request(
        mode,
        externalTargets.length > 0
          ? `Write access is outside the workspace: ${externalTargets.join(', ')}`
          : `Tool "${input.toolCall.name}" can modify workspace files.`,
        'high',
        externalTargets,
      );
    }

    if (input.tool.effects?.network?.url) return networkDecision(input, mode);

    if (toolMayRequireApproval(input.tool))
      return request(mode, `Tool "${input.toolCall.name}" requires authorization for its declared effects.`, 'medium');

    return { action: 'allow', risk: 'low', temporaryPathRoots: [] };
  }

  private evaluateReadBaseline(
    input: AgentPermissionDecisionInput,
    mode: AgentPermissionMode,
    workspaceRoot: string | null,
    reads: readonly string[],
    readRoots: readonly string[],
    knowledgeReadRoots: readonly string[],
  ): AgentPermissionDecision {
    if (!workspaceRoot && reads.length === 0) {
      return request(
        mode,
        `No project is open, so "${input.toolCall.name}" has no workspace to read within.`,
        'medium',
      );
    }
    const targets = reads.map((target) => resolveToolTarget(target, workspaceRoot));
    const externalTargets = targets.filter((target) => !isInsideWorkspace(target, workspaceRoot));
    if (externalTargets.length === 0) {
      return { action: 'allow', risk: 'low', temporaryPathRoots: [] };
    }
    const allowedTargets = externalTargets.filter(
      (target) =>
        gpuArtifactStoreHash(target) !== null ||
        readRoots.some((root) => isWithinRoot(target, root)) ||
        knowledgeReadRoots.some((root) => isWithinRootAllowingAliases(target, root)),
    );
    if (allowedTargets.length === externalTargets.length) {
      const matchingKnowledgeRoots = knowledgeReadRoots.filter((root) =>
        externalTargets.some((target) => isWithinRootAllowingAliases(target, root)),
      );
      return {
        action: 'allow',
        risk: 'low',
        temporaryPathRoots: [...new Set([...allowedTargets, ...matchingKnowledgeRoots])],
      };
    }
    return request(
      mode,
      workspaceRoot
        ? `Read access is outside the workspace: ${externalTargets.join(', ')}`
        : `No project is open; reading requires approval: ${externalTargets.join(', ')}`,
      'medium',
      externalTargets,
    );
  }
}

export const agentPermissionPolicyService = new AgentPermissionPolicyService();
