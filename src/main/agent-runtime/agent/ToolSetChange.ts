import type { AgentMessage, Message, ToolDefinition } from '../core/types';

/** The tool list a loop run last sent, and the last reply produced before the list last changed. */
export interface ToolSetHistory {
  sent: string | undefined;
  lastReplyBefore: AgentMessage | undefined;
}

/**
 * A tool list that differs from the one this run last sent (an MCP tool activated, or the final request sent without
 * tools) ends the tool loop the earlier replies were produced in. The request marks where: the position just after the
 * last such reply among the messages it sends. A reply compaction already rewrote is no longer among them, and nothing
 * is marked.
 */
export function markToolSetChange(
  toolSet: ToolSetHistory,
  tools: readonly ToolDefinition[],
  history: readonly AgentMessage[],
  sent: readonly Message[],
): number | undefined {
  const fingerprint = JSON.stringify(tools);
  if (toolSet.sent !== undefined && toolSet.sent !== fingerprint)
    toolSet.lastReplyBefore = history.findLast((message) => message.role === 'assistant');
  toolSet.sent = fingerprint;
  if (!toolSet.lastReplyBefore) return undefined;
  const index = sent.indexOf(toolSet.lastReplyBefore as Message);
  return index === -1 ? undefined : index + 1;
}
