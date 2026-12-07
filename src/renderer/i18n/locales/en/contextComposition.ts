export const enContextComposition = {
  'contextComposition.title': 'Context report',
  'contextComposition.back': 'Back',
  'contextComposition.openTurns': 'Turn by turn',
  'contextComposition.loading': 'Reading what this request carried…',
  'contextComposition.empty': 'This session has not sent a model request yet.',
  'contextComposition.earlierFormat':
    'An earlier version stored this request whole, so its composition cannot be shown. Clear stored requests in Settings › General › Request snapshots.',
  'contextComposition.request': 'Turn {turn} · call {call}',
  'contextComposition.backgroundRequest': 'Background task · call {call}',
  'contextComposition.latestRequest': 'Latest request',
  'contextComposition.previous': 'Previous call',
  'contextComposition.next': 'Next call',
  'contextComposition.used': 'used',
  'contextComposition.ringLabel': '{used} used, {tokens} tokens',
  'contextComposition.agent': 'Agent',
  'contextComposition.model': 'Model',
  'contextComposition.occupied': 'Tokens used',
  'contextComposition.measure': 'Measured',
  'contextComposition.calibrated': 'Calibrated to the provider',
  'contextComposition.estimated': 'Estimated locally',
  'contextComposition.calibratedNote':
    'Each item is counted with the local tokenizer, then scaled so the total matches the input tokens the provider reported.',
  'contextComposition.estimatedNote':
    'The provider did not report input tokens for this request; every item is a local tokenizer estimate.',
  'contextComposition.items': 'What it carried',
  'contextComposition.collapseAll': 'Collapse all',
  'contextComposition.expand': 'Expand',
  'contextComposition.collapse': 'Restore size',
  'contextComposition.ask': 'Ask the Agent',
  'contextComposition.askPrompt':
    'Analyse what this model request carried: which parts take the most, which could be trimmed or deferred, and how. The composition:\n{data}',
  'contextComposition.showFull': 'Show full text',
  'contextComposition.readMore': 'Read more',
  'contextComposition.textFailed': 'Could not read the full text of this item.',
  'contextComposition.offloaded': '{size} originally, summarized in the window',
  'contextComposition.about.system_prompt':
    "The app's core contract and the current Agent's profile. Switching Agents changes this part.",
  'contextComposition.about.instructions':
    'Rule files loaded from the user and project scopes, listed by source. Edit or remove the files to change them.',
  'contextComposition.about.skills':
    'Preloaded skills in full, and the catalog of skills the Agent can call on. Turn skills on or off in settings.',
  'contextComposition.about.runtime_context':
    'Facts the app adds to every request: the tools at hand, permissions, execution limits and the status note at the end of the request. The session decides them.',
  'contextComposition.about.tools':
    'Definitions of the built-in tools active in this request. Inactive tools are not here until they are activated.',
  'contextComposition.about.mcp_tools':
    'Tool definitions from connected MCP servers, grouped by server. Disconnect servers you do not use in MCP settings.',
  'contextComposition.about.subagents': 'The definition of the tool that delegates to subagents.',
  'contextComposition.about.subagentsWith':
    'The definition of the tool that delegates to subagents. This request could delegate to {agents}.',
  'contextComposition.about.conversation':
    'The compaction summary, then every turn since: messages, thinking, tool calls and results. It grows with the conversation and is compacted near the threshold.',
  'contextComposition.about.deferred_tools':
    'Tools listed by name only, whose definitions enter the window once activated. Figures are estimates of that.',
  'contextComposition.kind.skillCatalog': 'Skill catalog',
  'contextComposition.kind.summary': 'Compaction summary',
  'contextComposition.kind.userMessage': 'User message',
  'contextComposition.kind.assistantText': 'Answer',
  'contextComposition.kind.thinking': 'Thinking',
  'contextComposition.kind.toolCall': 'Call to {tool}',
  'contextComposition.kind.toolResult': 'Result of {tool}',
  'contextComposition.kind.image': 'Image',
  'contextComposition.kind.requestTail': 'Status note',
  'contextComposition.kind.turn': 'Turn {turn}',
  'contextComposition.deferred.builtin': 'Built-in tools',
  'contextComposition.segment.tools': 'Tool capabilities',
  'contextComposition.segment.facts': 'Runtime facts',
  'contextComposition.segment.permission': 'Permissions',
  'contextComposition.segment.profileLimits': 'Profile limits',
  'contextComposition.segment.executionLimits': 'Execution limits',
  'contextComposition.segment.approvedOffer': 'Approved execution',
  'contextComposition.segment.fileToolRouting': 'File tool routing',
} as const;
