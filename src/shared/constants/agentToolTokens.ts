/**
 * Canonical agent tool tokens and builtin tool ids.
 * Single source of truth for seed manifests, allowlist expansion, and Settings diagnostics.
 */

/** All builtin AgentTool ids after Task-owned background execution tools (60). */
export const BUILTIN_AGENT_TOOL_IDS = [
  'shell',
  'read_file',
  'artifact_read',
  'read_image',
  'write_file',
  'edit_file',
  'glob',
  'grep',
  'project_map',
  'git_status',
  'git_diff',
  'git_log',
  'git_add',
  'git_unstage',
  'git_commit',
  'web_fetch',
  'web_search',
  'delete_file',
  'move_file',
  'copy_file',
  'notebook_edit',
  'task_create',
  'task_update',
  'task_get',
  'task_list',
  'task_stop',
  'turn_complete',
  'subagent_report',
  'background_query',
  'background_wait',
  'background_result',
  'background_message',
  'background_cancel',
  'background_join',
  'ask_user',
  'memory_search',
  'memory_read',
  'memory_write',
  'memory_delete',
  'plan_artifact',
  'output_register',
  'skills',
  'skill_read',
  'mcp',
  'subagent',
  'runtime_context',
  'gpu',
  'tool_search',
  'code_interpreter',
  'tool_script',
  'knowledge_browse',
  'knowledge_search',
  'knowledge_read',
  'knowledge_compile',
  'knowledge_candidate_create',
  'investigation_schema',
  'investigation_read',
  'investigation_write',
  'investigation_list',
  'present_ui',
] as const;

export type BuiltinAgentToolId = (typeof BUILTIN_AGENT_TOOL_IDS)[number];

export const BUILTIN_AGENT_TOOL_ID_SET = new Set<string>(BUILTIN_AGENT_TOOL_IDS);

/** Manifest-facing canonical tokens → concrete tool ids. */
export const CANONICAL_TOOL_TOKEN_EXPANSIONS: Record<string, string[]> = {
  read: ['read_file', 'read_image', 'artifact_read'],
  image: ['read_image'],
  interpreter: ['code_interpreter'],
  search: ['glob', 'grep'],
  web: ['web_fetch', 'web_search'],
  git: ['git_status', 'git_diff', 'git_log', 'git_add', 'git_unstage', 'git_commit'],
  shell: ['shell'],
  write: ['write_file'],
  edit: ['edit_file'],
  askUser: ['ask_user'],
  task: [
    'task_create',
    'task_update',
    'task_get',
    'task_list',
    'task_stop',
    'turn_complete',
    'subagent_report',
    'background_query',
    'background_wait',
    'background_result',
    'background_message',
    'background_cancel',
    'background_join',
    'output_register',
  ],
  memory: ['memory_search', 'memory_read'],
  'memory-write': ['memory_write', 'memory_delete'],
  'file-manage': ['delete_file', 'move_file', 'copy_file', 'notebook_edit'],
  planArtifact: ['plan_artifact'],
  output: ['output_register'],
  skill: ['skills', 'skill_read'],
  mcp: ['mcp', 'mcp__*'],
  tool_search: ['tool_search'],
  runtimeContext: ['runtime_context'],
  gpu: ['gpu'],
  subagent: ['subagent'],
  knowledge: [
    'knowledge_browse',
    'knowledge_search',
    'knowledge_read',
    'knowledge_compile',
    'knowledge_candidate_create',
  ],
  investigation: ['investigation_schema', 'investigation_read', 'investigation_write', 'investigation_list'],
};

export interface ToolTokenDiagnostic {
  token: string;
  message: string;
}

export function expandCanonicalToolToken(toolName: string): string[] {
  return CANONICAL_TOOL_TOKEN_EXPANSIONS[toolName] ?? [toolName];
}

/**
 * Diagnose manifest tool tokens that cannot expand to runtime tools.
 * Fail-visible: an unknown token is reported, never silently ignored.
 */
export function diagnoseManifestToolTokens(tokens: string[]): ToolTokenDiagnostic[] {
  const diagnostics: ToolTokenDiagnostic[] = [];
  for (const raw of tokens) {
    const token = raw.trim();
    if (!token) continue;
    if (CANONICAL_TOOL_TOKEN_EXPANSIONS[token]) continue;
    if (BUILTIN_AGENT_TOOL_ID_SET.has(token) || token.startsWith('mcp__') || token.endsWith('*')) {
      continue;
    }
    diagnostics.push({
      token,
      message: `Unknown tool token "${token}". Use a canonical token (e.g. read, search, task, git) or a concrete tool id.`,
    });
  }
  return diagnostics;
}
