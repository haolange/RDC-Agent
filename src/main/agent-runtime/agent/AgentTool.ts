import { toolAccessOf, type ToolAccess } from '@shared/constants/toolAccess';
import { toolParameterSchema } from '../core/toolParameterSchema';
import type { ErrorCode } from '@shared/errors/errorCodes';
import type { GpuOutputIdentity } from '../../gpu-tool/gpuOutputIdentity';
import type { GpuTurnBinding } from '../../gpu-tool/GpuTurnBindings';
import type { ImageContent, JsonSchema, TextContent, ToolDefinition } from '../core/types';
import type { RuntimeCaptureRecovery } from '../orchestration/RuntimeCaptureRecovery';

export type AgentToolPermissionHint = 'readonly' | 'session_mutation' | 'mutation' | 'destructive';

export interface AuthorizedGpuCall {
  operation: string;
  contextId: string;
  leaseVersion: number;
  replaySessionId: string;
  captureFileId?: string;
  argsFingerprint: string;
  definition: import('../../gpu-tool/GpuOperationCatalog').GpuOperationDefinition;
  args: Record<string, unknown>;
  protectedPaths: readonly string[];
  syncFastPath: boolean;
}

/**
 * 工具执行上下文：把当前会话的 project root 透传到工具执行层，
 * 使文件/搜索/shell 工具相对「当前激活项目」解析路径，而不是应用 process.cwd()。
 *
 * - `workspaceRoot`：工具 base 解析根（优先取 projectRootPath）。
 * - `projectRootPath`：当前激活项目的根目录，可能为 null（无项目上下文）。
 * - `projectId` / `sessionId`：用于事件/审计关联。
 */
export interface ToolExecutionContext {
  /** Session-owned volatile state; never persisted or shared with child sessions. */
  successfulFileReads?: Set<string>;
  /** Main-owned, private execution binding; never serialized to the model. */
  gpuBinding?: GpuTurnBinding;
  /** Validated native GPU call cached from synchronous baseline admission. */
  gpuAuthorized?: AuthorizedGpuCall;
  /** Main-owned approved capture lifecycle; never serialized as a tool argument. */
  captureControl?: import('../orchestration/ApprovedCaptureController').ApprovedCaptureController;
  agentId?: string;
  /** Frozen profile ceiling. Native GPU execution requires `full`. */
  accessCeiling?: import('@shared/types/agentManifest').AgentAccessCeiling;
  turnId?: string;
  excludeGpuLeaseTools?: boolean;
  workspaceRoot: string;
  projectRootPath: string | null;
  projectId: string | null;
  sessionId: string | null;
  /** Frozen route vision capability; image tools fail closed when not native. */
  visionInputMode?: 'native' | 'disabled';
  /** Per-call temporary path roots; never module-global. */
  temporaryAllowedPathRoots?: readonly string[];
  /** Existing regular files approved for replacement by this exact native call. */
  gpuOverwriteFiles?: readonly GpuOutputIdentity[];
  /** Exact protected native paths approved by the user for this call. */
  gpuProtectedPaths?: readonly string[];
  /** Frozen Knowledge roots for reference formatting; not a filesystem access grant. */
  knowledgeReadRoots?: readonly string[];
  /** Runs another tool on behalf of this call, through the same executor and all of its gates. */
  nestedToolCall?: (request: NestedToolRequest, signal?: AbortSignal) => Promise<NestedToolOutcome>;
}

export interface NestedToolRequest {
  parentToolCallId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
}

/** A nested call as the calling program reads it: the complete result, not the model-facing presentation of it. */
export type NestedToolOutcome = {
  /** Set when the call left the replay quarantined and the host acted on it; `text` or `message` ends with it too. */
  runtimeRecovery?: RuntimeCaptureRecovery;
} & (
  | { ok: true; value: { text: string; data: unknown; evidence: { ref: string; hash: string } | null } }
  | { ok: false; code: ErrorCode; message: string }
);

/**
 * How a call is scheduled within one model round and which project resource claim its effect takes.
 *
 * - `shared`: may run beside other parallel calls in a consecutive group; its effect takes a shared claim.
 * - `exclusive`: runs alone and its effect takes the exclusive claim.
 * - `orchestration-parallel`: dispatch or wait only; may run in a parallel group and takes no claim, because the
 *   delegated work it starts or joins acquires its own claims (taking one here would deadlock on that work).
 * - `orchestration-serial`: dispatch or task bookkeeping that runs alone and takes no claim.
 */
export type AgentToolConcurrency = 'shared' | 'exclusive' | 'orchestration-parallel' | 'orchestration-serial';

/**
 * A human prompt the host runs in place of `execute`: `user-input` asks the user questions; `plan-review`
 * submits the plan for review, and a result approved by the user ends the planning turn.
 */
export type AgentToolInteraction = 'user-input' | 'plan-review';

/** How a call's result is kept as session evidence and presented to the model. */
export interface AgentToolResultPresentation {
  /** Keep a session evidence URI/hash for this result even when it is below the offload threshold. */
  readonly pinEvidence?: (args: Record<string, unknown>, result: AgentToolResult) => boolean;
  /** Error results are kept as evidence like successes: the run they report did execute. */
  readonly keepErrorResults?: boolean;
  /** A native GPU failure that carries a delivery result reaches the model as pinned evidence, not as bare text. */
  readonly deliversNativeFailure?: boolean;
}

/** The live capture a call reaches, read from its validated arguments. */
export interface AgentToolCaptureAccess {
  /** The call reads or drives the live replay, so the approved capture controller must allow live access. */
  readonly live: (args: Record<string, unknown>) => boolean;
  /** The call recovers a faulted capture: affected children are joined after authorization, before the resource claim. */
  readonly recovers?: (args: Record<string, unknown>) => boolean;
  readonly discovery?: 'none' | 'observe' | 'full';
}

/**
 * Behaviour the runtime reads from the tool rather than from its name. `concurrency` is required for every
 * tool; MCP tools share `MCP_TOOL_SPEC`. Discovery combines an explicit approval requirement with
 * declared effects and the tool's access class. Actual authorization applies to each call.
 */
export interface AgentToolSpec {
  /** The instance supplies the access class for tools whose authority varies per turn. */
  readonly access?: ToolAccess;
  readonly concurrency: AgentToolConcurrency;
  readonly isReadOnly: boolean;
  readonly isDestructive: boolean;
  readonly sideEffect?: 'none' | 'process' | 'filesystem' | 'network' | 'session';
  readonly category?: 'file' | 'search' | 'system' | 'comm' | 'web' | 'task';
  readonly requiresApproval?: boolean;
  readonly interaction?: AgentToolInteraction;
  readonly presentation?: AgentToolResultPresentation;
  readonly capture?: AgentToolCaptureAccess;
  /**
   * How the turn's frozen Knowledge roots reach the call: `read-access` adds them to the call's temporary
   * readable roots; `reference` passes them in the execution context for reference formatting only.
   */
  readonly knowledgeRoots?: 'read-access' | 'reference';
  /** Each call reserves one subagent from the delegation budget before its group is dispatched. */
  readonly dispatchesSubagent?: boolean;
  /** Lifecycle declaration tools (such as `turn_complete`) remain callable once `maxToolCalls` is reached. */
  readonly exemptFromToolCallBudget?: boolean;
  /** A successful result names deferred tools that become active for the rest of the turn. */
  readonly activatesDeferredTools?: boolean;
  /**
   * The argument that holds host shell command text. Permission review applies the catastrophic-pattern hard deny,
   * the file-tool bypass check, command prefix rules, the risk analyzer and the routine command set to it.
   */
  readonly shellCommand?: string;
  /** Argument containing code executed by the configured local interpreter. */
  readonly hostCode?: string;
}

/**
 * What a call can touch, declared once by the tool. Permission review reads these
 * facts and never infers them from a tool name. Paths are dotted argument keys.
 */
export interface AgentToolEffects {
  /** Arguments naming filesystem locations the call reads. */
  readonly reads?: readonly string[];
  /** Arguments naming filesystem locations the call creates, changes, moves or deletes. */
  readonly writes?: readonly string[];
  /** Argument holding a glob whose fixed prefix is a read location. */
  readonly readPattern?: string;
  /**
   * The call reaches the network. `url` names the argument that chooses the destination; without it the call goes
   * only to fixed public services the tool itself names, and what it sends is a part of what the model already sees.
   */
  readonly network?: { readonly url?: string };
}

interface ToolResultContent {
  content: (TextContent | ImageContent)[];
  /**
   * Pixels stored as evidence beside the result receipt but never shown to the model, such as the source image of a
   * region read. Artifactization consumes them; they never reach a provider request.
   */
  evidenceImages?: ImageContent[];
  /** The structured result for a program that called the tool; never shown to the model or stored. */
  structuredData?: unknown;
}

export interface AgentToolSuccess<TDetails = unknown> extends ToolResultContent {
  isError?: false;
  details?: TDetails;
}

/** A failed result names its registered code; `toolFailure` builds it. */
export interface AgentToolFailure extends ToolResultContent {
  isError: true;
  details: { readonly [key: string]: unknown; readonly code: ErrorCode };
}

export type AgentToolResult<TDetails = unknown> = AgentToolSuccess<TDetails> | AgentToolFailure;

export interface AgentTool<TParams extends object = Record<string, unknown>, TDetails = unknown> {
  readonly name: string;
  readonly label?: string;
  readonly description: string;
  readonly parameters: JsonSchema;
  /**
   * The schema arguments are validated against when it differs from the provider-facing `parameters`: an MCP tool
   * validates against its server's declared schema and sends providers a projection of it.
   */
  readonly argumentSchema?: JsonSchema;
  readonly pollable?: boolean;
  readonly permissionHint?: AgentToolPermissionHint;
  readonly spec: AgentToolSpec;
  readonly effects?: AgentToolEffects;

  /** Reject semantically invalid arguments before permission review or execution. */
  validateArgs?(args: TParams): void;

  execute(
    toolCallId: string,
    args: TParams,
    signal?: AbortSignal,
    onUpdate?: (partialResult: unknown) => void,
    context?: ToolExecutionContext,
  ): Promise<AgentToolResult<TDetails>>;
}

export function agentToolAccess(tool: Pick<AgentTool, 'name' | 'spec'>): ToolAccess {
  return tool.spec.access ?? toolAccessOf(tool.name);
}

/**
 * Whether a call may need consent, from what the tool declares it does. The access class decides which agents may hold a
 * tool; it adds consent only for a tool that does not declare it writes session state alone: publishing an output is
 * kept from read-only agents, yet only copies a project file into the run.
 */
export function toolMayRequireApproval(tool: Pick<AgentTool, 'name' | 'spec' | 'permissionHint' | 'effects'>): boolean {
  const access = agentToolAccess(tool);
  return Boolean(
    tool.spec.requiresApproval ||
    tool.spec.shellCommand ||
    tool.spec.hostCode ||
    tool.effects?.network?.url ||
    tool.effects?.writes?.length ||
    tool.permissionHint === 'mutation' ||
    tool.permissionHint === 'destructive' ||
    (access === 'mutate' && tool.permissionHint !== 'session_mutation') ||
    access === 'execute',
  );
}

export function toolToDefinition(
  tool: Pick<AgentTool, 'name' | 'description' | 'parameters' | 'pollable'>,
): ToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    parameters: toolParameterSchema(tool.parameters),
    ...(tool.pollable ? { pollable: true } : {}),
  };
}
