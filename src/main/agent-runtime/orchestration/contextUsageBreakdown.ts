import { charsToTokens } from '@shared/utils/tokens';
import { isMcpPrefixedToolName } from './deferredTools';
import type { ContextUsageBreakdownEntry } from '@shared/types/session';
import type { PromptPlan } from '@shared/types/rdcRuntime';
import type { ToolDefinition } from '../core/types';

export interface ContextUsageBreakdownInput {
  promptMetrics: PromptPlan['metrics'];
  activeTools: readonly ToolDefinition[];
  deferredMcp: readonly ToolDefinition[];
  deferredBuiltin: readonly ToolDefinition[];
  classified: {
    summaryTokens: number;
    conversationTokens: number;
    conversationCount: number;
  };
  imageTokenAdjustment?: number;
  freeTokens?: number;
}

/** Builds structured token-usage segments shared by initial turn preparation and runtime turn updates. */
export function buildContextUsageBreakdown(input: ContextUsageBreakdownInput): ContextUsageBreakdownEntry[] {
  const { promptMetrics, activeTools, deferredMcp, deferredBuiltin, classified } = input;
  const isMcp = (definition: ToolDefinition) => isMcpPrefixedToolName(definition.name);
  const isSubagent = (definition: ToolDefinition) => definition.name === 'subagent';
  const mcpDefs = activeTools.filter(isMcp);
  const subagentDefs = activeTools.filter(isSubagent);
  const systemDefs = activeTools.filter((definition) => !isMcp(definition) && !isSubagent(definition));

  return [
    { id: 'system_prompt', tokens: charsToTokens(promptMetrics.systemPrompt) },
    ...(promptMetrics.scopedInstructions > 0
      ? [{ id: 'memory_files' as const, tokens: charsToTokens(promptMetrics.scopedInstructions) }]
      : []),
    ...(promptMetrics.skills > 0 ? [{ id: 'skills' as const, tokens: charsToTokens(promptMetrics.skills) }] : []),
    { id: 'system_tools', tokens: charsToTokens(JSON.stringify(systemDefs).length), count: systemDefs.length },
    ...(mcpDefs.length > 0
      ? [
          {
            id: 'mcp_tools' as const,
            tokens: charsToTokens(JSON.stringify(mcpDefs).length),
            count: mcpDefs.length,
          },
        ]
      : []),
    ...(deferredMcp.length > 0
      ? [
          {
            id: 'mcp_tools_deferred' as const,
            tokens: charsToTokens(JSON.stringify(deferredMcp).length),
            count: deferredMcp.length,
          },
        ]
      : []),
    ...(deferredBuiltin.length > 0
      ? [
          {
            id: 'builtin_tools_deferred' as const,
            tokens: charsToTokens(JSON.stringify(deferredBuiltin).length),
            count: deferredBuiltin.length,
          },
        ]
      : []),
    ...(subagentDefs.length > 0
      ? [
          {
            id: 'subagent_definitions' as const,
            tokens: charsToTokens(JSON.stringify(subagentDefs).length),
            count: subagentDefs.length,
          },
        ]
      : []),
    ...(classified.summaryTokens > 0
      ? [{ id: 'summarized_conversation' as const, tokens: classified.summaryTokens }]
      : []),
    {
      id: 'conversation',
      tokens: classified.conversationTokens + (input.imageTokenAdjustment ?? 0),
      count: classified.conversationCount,
    },
    ...(input.freeTokens !== undefined ? [{ id: 'free' as const, tokens: input.freeTokens }] : []),
  ];
}
