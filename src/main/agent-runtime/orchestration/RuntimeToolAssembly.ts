/**
 * RuntimeToolAssembly — resolveRuntimeTools: the runtime allowlist, the workbench tool set and
 * the turn's tool map. Tool declarations live in TurnControlTools, WorkbenchTools and the tool modules.
 */

import { ownsReplayLifecycle, type AgentAccessCeiling } from '@shared/types/agentManifest';
import { isRdcLeaseToolName } from '@shared/constants/rdcLeaseTools';
import { INVESTIGATION_DELIVERABLES } from '@shared/types/renderdocInvestigation';
import { isSubagentScopeId } from '@shared/utils/executionScope';
import { toolToDefinition } from '../agent/AgentTool';
import { toolValidator } from '../core/ToolValidator';
import { createToolSearchTool, getPrimitiveTools } from '../tools';
import { createOutputRegistrationTool } from '../../reports/OutputRegistrationTool';
import { createKnowledgeTools } from '../../knowledge/KnowledgeTools';
import { createInvestigationTools } from '../../investigation/InvestigationTools';
import { createPresentUiTool } from '../../investigation/surface/PresentUiTool';
import { expandCanonicalToolToken, isToolAllowedByFrozenAllowlist, normalizeToolName } from './RuntimeToolPolicy';
import { createRdcProbeTool } from './RdcProbeTool';
import { createTaskRuntimeTools as assembleTaskRuntimeTools } from './TaskRuntimeTools';
import { createRuntimeContextTool, createTurnCompletionTool } from './TurnControlTools';
import {
  createAskUserTool,
  createMcpCatalogTool,
  createMemoryDeleteTool,
  createMemoryReadTool,
  createMemorySearchTool,
  createMemoryWriteTool,
  createSkillReadTool,
  createSkillsCatalogTool,
} from './WorkbenchTools';
import { CompletionChecklistError, collectCompletionGaps } from './TurnCompletionChecklist';
import { declaredTaskSettlement, joinActiveDelegations, listUnfinishedDirectTasks } from './DirectTaskTurnLifecycle';
import type { TurnHandle } from './TurnCoordinator';
import type { McpConnectionCoordinator } from './McpConnectionCoordinator';
import type { ActiveTurnLookup, ResolvedRuntimeTools, RuntimeToolResolver } from './orchestratorTypes';
import type { RuntimeToolPolicyCheck } from './ToolCallAdmission';
import type { SubagentRunner } from './SubagentRunner';
import type { BackgroundSubagentService } from './BackgroundSubagentService';
import type { ScopedMemoryStores } from '../memory/MemoryStore';
import type { ToolDefinition } from '../core/types';
import type { AgentTool } from '../agent/AgentTool';
import type { AgentRole } from '@shared/types/agent';

export interface RuntimeToolAssemblyDeps {
  mcp: McpConnectionCoordinator;
  activeTurns: ActiveTurnLookup;
  memory: ScopedMemoryStores;
  subagentTools: Pick<SubagentRunner, 'createSubagentTools'>;
  backgroundTools?: Pick<BackgroundSubagentService, 'createTools' | 'join'>;
}

export class RuntimeToolAssembly implements RuntimeToolResolver, RuntimeToolPolicyCheck {
  constructor(private readonly deps: RuntimeToolAssemblyDeps) {}

  createToolSignature(tools: ToolDefinition[]): string {
    return tools
      .map((tool) => tool.name)
      .sort()
      .join('|');
  }

  matchesToolAllowlist(toolName: string, toolAllowlist: string[]): boolean {
    const normalizedToolName = normalizeToolName(toolName);
    return toolAllowlist.some((entry) =>
      expandCanonicalToolToken(entry).some((expandedEntry) => {
        const normalizedEntry = normalizeToolName(expandedEntry);
        if (normalizedEntry === '*' || normalizedEntry === normalizedToolName) {
          return true;
        }
        if (normalizedEntry.endsWith('.*') && normalizedToolName.startsWith(normalizedEntry.slice(0, -1))) {
          return true;
        }
        if (normalizedEntry.endsWith('*') && normalizedToolName.startsWith(normalizedEntry.slice(0, -1))) {
          return true;
        }
        return false;
      }),
    );
  }

  isAllowedForRuntime(
    agentId: AgentRole,
    toolName: string,
    frozenToolAllowlist?: readonly string[],
    excludeRdcLeaseTools?: boolean,
  ): boolean {
    if (excludeRdcLeaseTools && isRdcLeaseToolName(toolName)) {
      return false;
    }
    return isToolAllowedByFrozenAllowlist(toolName, agentId, frozenToolAllowlist ?? []);
  }

  createTaskRuntimeTools(sessionId?: string | null, turnHandle?: TurnHandle | null): AgentTool[] {
    return assembleTaskRuntimeTools({ sessionId, turnHandle, activeTurns: this.deps.activeTurns });
  }

  createPlanArtifactTool(sessionId?: string | null): AgentTool<
    {
      title?: string;
      summary?: string[];
      content?: string;
      captureScope?: unknown;
      verificationTarget?: unknown;
      deliverables?: unknown;
      requiredOutputs?: unknown;
      knowledgeRetrieval?: string;
    },
    { sessionId: string | null }
  > {
    return {
      name: 'plan_artifact',
      label: 'Submit Plan for Review',
      description:
        'Submit the current session plan for in-loop human review. Title, a 1-4 item summary, and Markdown content are required. Settle any direct Task this turn started with its actual result first; approval ends the planning turn. The runtime writes session://plans/plan.md and pauses until the user approves or rejects. Approval freezes the plan; the user clicks a declared continue action, and the executing Agent creates the Tasks the plan needs. The plan lives here, not in the final answer.',
      parameters: {
        type: 'object',
        required: ['title', 'summary', 'content'],
        properties: {
          title: { type: 'string', description: 'Short plan title shown on the review card.' },
          summary: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 4,
            description: 'One to four concise summary lines. Do not put the full plan here.',
          },
          content: {
            type: 'string',
            description:
              'Markdown plan body for the person reviewing it. Use ## headings for sections. The title, summary and body name passes, textures, draws and event numbers; session:// URIs, record, Task and call IDs, UUIDs and long hex hashes are refused there and go in requiredOutputs, captureScope or a final "## Execution references" section. The host appends the investigation execution contract; do not write it.',
          },
          captureScope: {
            type: 'object',
            additionalProperties: false,
            required: ['inputIds', 'deviceId', 'comparisonGoal'],
            description:
              'For capture selection, name the registered inputs and device from runtime_context.capturePlanning and describe the comparison. The host freezes their hashes. General uses its owning lease to investigate the current capture and return to its entry.',
            properties: {
              inputIds: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string', minLength: 1 } },
              deviceId: { type: 'string', minLength: 1 },
              comparisonGoal: { type: 'string', minLength: 1, maxLength: 4000 },
            },
          },
          verificationTarget: {
            type: 'string',
            enum: ['causal_counterfactual', 'observed_evidence'],
            description:
              'Optional verification target for an investigation plan. Debugger and Optimizer default to causal_counterfactual; set observed_evidence only when the goal is strictly localization, state/binding inspection, or read-only analysis without claiming a causal root cause.',
          },
          deliverables: {
            type: 'array',
            maxItems: INVESTIGATION_DELIVERABLES.length,
            items: { type: 'string', enum: [...INVESTIGATION_DELIVERABLES] },
            description:
              'What an investigation plan hands over beside its report. List visual_report when the user asks for a visual report; the user settings may add it. The investigation cannot complete without each approved deliverable.',
          },
          knowledgeRetrieval: {
            type: 'string',
            minLength: 1,
            maxLength: 4000,
            description:
              'Required for an investigation plan, after a researcher run has ended: what was searched (the knowledge base, and the web if researcher went there), which cases matched and how far each applies to this capture, and how that sets the first check. Say so when nothing matched or the search failed. Written for the person reviewing the plan; the host shows it as its own section.',
          },
          requiredOutputs: {
            type: 'array',
            minItems: 1,
            maxItems: 32,
            description:
              'Required for an investigation plan: what the investigation owes, frozen with the approval. One entry per verifiable answer to the user. Whichever Tasks General creates during execution fill these keys in a completed result; completed requires every key. kind text: the value is the answer itself. kind evidence: the value lists the IDs of the current Claim, Evidence or Experiment records that support it. Keys are distinct.',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['key', 'kind', 'description'],
              properties: {
                key: { type: 'string', minLength: 1, maxLength: 256 },
                kind: { type: 'string', enum: ['text', 'evidence'] },
                description: {
                  type: 'string',
                  minLength: 1,
                  maxLength: 600,
                  description: 'What the output answers, in plain words for the user reviewing the plan.',
                },
              },
            },
          },
        },
      },
      permissionHint: 'session_mutation',
      spec: {
        isReadOnly: false,
        concurrency: 'exclusive',
        isDestructive: false,
        sideEffect: 'session',
        category: 'comm',
        requiresApproval: false,
        interaction: 'plan-review',
      },
      async execute() {
        return {
          content: [
            {
              type: 'text',
              text: 'plan_artifact must be executed by the conversation plan review bridge.',
            },
          ],
          isError: true,
          details: { sessionId: sessionId ?? null },
        };
      },
    };
  }

  createWorkbenchTools(agentId: AgentRole, sessionId?: string | null, turnHandle?: TurnHandle | null): AgentTool[] {
    return [
      createAskUserTool(agentId),
      createMemorySearchTool(this.deps.memory, sessionId),
      createMemoryReadTool(this.deps.memory, sessionId),
      createMemoryWriteTool(this.deps.memory),
      createMemoryDeleteTool(this.deps.memory),
      this.createPlanArtifactTool(sessionId),
      createOutputRegistrationTool({
        sessionId,
        runId: turnHandle?.runId,
        projectRootPath: turnHandle?.eventSink?.projectRootPath,
      }) as unknown as AgentTool,
      createSkillsCatalogTool(agentId),
      createSkillReadTool(agentId),
      createMcpCatalogTool(this.deps.mcp),
      ...createKnowledgeTools(sessionId),
      ...createInvestigationTools(sessionId, {
        turnMission: () => turnHandle?.subagentBudget.investigationMission ?? null,
      }),
      // A subagent's answer reaches its parent, never the person, so it has no answer to show an interface in.
      ...(sessionId && isSubagentScopeId(sessionId) ? [] : [createPresentUiTool(sessionId)]),
      ...this.deps.subagentTools.createSubagentTools(agentId, sessionId, turnHandle),
      ...(this.deps.backgroundTools?.createTools(agentId, sessionId, turnHandle) ?? []),
    ];
  }

  resolveRuntimeTools(
    agentId: AgentRole,
    toolAllowlist: string[],
    sessionId?: string | null,
    turnHandle?: TurnHandle | null,
    projectId?: string | null,
    projectRootPath?: string | null,
    mcpPoolKey?: string | null,
    options?: { excludeRdcLeaseTools?: boolean; excludeSubagent?: boolean; accessCeiling?: AgentAccessCeiling },
  ): ResolvedRuntimeTools {
    const excludeRdcLeaseTools =
      options?.excludeRdcLeaseTools === true || turnHandle?.runtimePlan?.excludeRdcLeaseTools === true;
    const excludeSubagent = options?.excludeSubagent === true || turnHandle?.runtimePlan?.excludeSubagent === true;
    const availableTools = new Map<string, AgentTool>();
    for (const tool of getPrimitiveTools()) {
      availableTools.set(normalizeToolName(tool.name), tool);
    }
    for (const tool of this.createTaskRuntimeTools(sessionId, turnHandle)) {
      availableTools.set(normalizeToolName(tool.name), tool);
    }
    const turnCompletionTool = createTurnCompletionTool(turnHandle, async (declaration) => {
      if (sessionId && turnHandle) {
        const joined = await joinActiveDelegations({
          sessionId,
          turnHandle,
          declaration,
          joinExecution: (executionId) => this.deps.backgroundTools?.join(executionId) ?? Promise.resolve(),
        });
        if (joined) turnHandle.noteCompletionAction(joined);
      }
      const gaps = await collectCompletionGaps({ sessionId, turnHandle, declaration });
      if (gaps.length) throw new CompletionChecklistError(gaps);
      const settlement = declaredTaskSettlement(declaration);
      if (settlement && sessionId && turnHandle) {
        const open = await listUnfinishedDirectTasks({
          sessionId,
          turnId: turnHandle.turnId,
          generation: turnHandle.generation,
        });
        if (open.length)
          turnHandle.noteCompletionAction(
            `Direct Task(s) ${open.map((item) => item.taskId).join(', ')} are still open; the host settles them as ${settlement.disposition} with your summary when the turn ends.`,
          );
      }
    });
    availableTools.set(turnCompletionTool.name, turnCompletionTool);
    const runtimeContextTool = createRuntimeContextTool(
      sessionId,
      projectId ?? turnHandle?.eventSink?.projectId ?? null,
    );
    availableTools.set(runtimeContextTool.name, runtimeContextTool);
    if (!excludeRdcLeaseTools) {
      const accessCeiling = options?.accessCeiling ?? turnHandle?.runtimePlan?.accessCeiling;
      const rdcProbeTool = createRdcProbeTool(
        sessionId,
        projectId ?? turnHandle?.eventSink?.projectId ?? null,
        ownsReplayLifecycle({ agentId, accessCeiling }),
      );
      availableTools.set(rdcProbeTool.name, rdcProbeTool as unknown as AgentTool);
    }
    for (const tool of this.createWorkbenchTools(agentId, sessionId, turnHandle)) {
      if (excludeSubagent && normalizeToolName(tool.name) === 'subagent') continue;
      availableTools.set(normalizeToolName(tool.name), tool);
    }
    // The built-in tool set is complete here. Each schema compiles once (ToolValidator remembers it), so a keyword
    // the validator cannot enforce fails this assembly instead of every call; MCP schemas compiled when their server
    // connected.
    for (const tool of availableTools.values()) toolValidator.assertCompilable(tool.parameters, tool.name);
    for (const tool of this.deps.mcp.getAgentTools(
      projectRootPath ?? turnHandle?.eventSink?.projectRootPath ?? null,
      mcpPoolKey ?? null,
    )) {
      availableTools.set(normalizeToolName(tool.name), tool);
    }
    // tool_search 只能发现 allowlist + runtime policy 过滤后的工具集，
    // 否则模型会看到（并尝试调用）本轮被禁止的工具。
    const toolSearchTool = createToolSearchTool(() =>
      Array.from(availableTools.values()).filter(
        (tool) =>
          this.matchesToolAllowlist(tool.name, toolAllowlist) &&
          this.isAllowedForRuntime(agentId, tool.name, toolAllowlist, excludeRdcLeaseTools),
      ),
    );
    toolValidator.assertCompilable(toolSearchTool.parameters, toolSearchTool.name);
    availableTools.set(normalizeToolName(toolSearchTool.name), toolSearchTool);

    const definitions: ToolDefinition[] = [];
    const toolMap = new Map<string, AgentTool>();
    for (const tool of availableTools.values()) {
      if (!this.matchesToolAllowlist(tool.name, toolAllowlist)) continue;
      if (!this.isAllowedForRuntime(agentId, tool.name, toolAllowlist, excludeRdcLeaseTools)) continue;
      const normalized = normalizeToolName(tool.name);
      if (!toolMap.has(normalized)) {
        toolMap.set(normalized, tool);
        definitions.push(toolToDefinition(tool));
      }
    }
    return { definitions, toolMap };
  }
}
