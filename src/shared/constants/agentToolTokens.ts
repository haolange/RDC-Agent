/**
 * Canonical agent tool tokens and builtin tool ids.
 * Single source of truth for seed manifests, allowlist expansion, and Settings diagnostics.
 */

/** All builtin AgentTool ids after Task-owned background execution tools (58). */
export const BUILTIN_AGENT_TOOL_IDS = [
  'shell',
  'read_file',
  'artifact_read',
  'read_image',
  'write_file',
  'edit_file',
  'glob',
  'grep',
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
  'rdc_probe',
  'tool_search',
  'code_interpreter',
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

/**
 * 工具面分层：core 每请求常驻注入 schema；extended 走 deferred 机制，
 * 由 tool_search 发现或直接调用 fail-open 激活后再注入（与 mcp__* 同机制）。
 */
export type BuiltinAgentToolTier = 'core' | 'extended';

export const BUILTIN_AGENT_TOOL_TIERS: Record<BuiltinAgentToolId, BuiltinAgentToolTier> = {
  shell: 'core',
  read_file: 'core',
  artifact_read: 'core',
  read_image: 'core',
  write_file: 'core',
  edit_file: 'core',
  glob: 'core',
  grep: 'core',
  git_status: 'core',
  git_diff: 'core',
  git_log: 'core',
  git_add: 'extended',
  git_unstage: 'extended',
  git_commit: 'extended',
  web_fetch: 'core',
  web_search: 'core',
  delete_file: 'extended',
  move_file: 'extended',
  copy_file: 'extended',
  notebook_edit: 'extended',
  task_create: 'extended',
  task_update: 'extended',
  task_get: 'extended',
  task_list: 'extended',
  task_stop: 'extended',
  turn_complete: 'core',
  subagent_report: 'core',
  background_query: 'core',
  background_wait: 'core',
  background_result: 'core',
  background_message: 'core',
  background_cancel: 'core',
  background_join: 'core',
  ask_user: 'core',
  memory_search: 'extended',
  memory_read: 'extended',
  memory_write: 'extended',
  memory_delete: 'extended',
  plan_artifact: 'extended',
  output_register: 'extended',
  skills: 'core',
  skill_read: 'core',
  mcp: 'extended',
  subagent: 'extended',
  runtime_context: 'core',
  rdc_probe: 'core',
  tool_search: 'core',
  code_interpreter: 'extended',
  knowledge_browse: 'extended',
  knowledge_search: 'extended',
  knowledge_read: 'extended',
  knowledge_compile: 'extended',
  knowledge_candidate_create: 'extended',
  investigation_schema: 'extended',
  investigation_read: 'extended',
  investigation_write: 'extended',
  investigation_list: 'extended',
  present_ui: 'core',
};

export function getBuiltinToolTier(toolName: string): BuiltinAgentToolTier | null {
  return BUILTIN_AGENT_TOOL_ID_SET.has(toolName) ? BUILTIN_AGENT_TOOL_TIERS[toolName as BuiltinAgentToolId] : null;
}

/** Manifest-facing canonical tokens → concrete tool ids. */
export const CANONICAL_TOOL_TOKEN_EXPANSIONS: Record<string, string[]> = {
  read: ['read_file', 'read_image', 'artifact_read'],
  image: ['read_image'],
  interpreter: ['code_interpreter'],
  code_interpreter: ['code_interpreter'],
  search: ['glob', 'grep'],
  web: ['web_fetch', 'web_search'],
  git: ['git_status', 'git_diff', 'git_log', 'git_add', 'git_unstage', 'git_commit'],
  shell: ['shell'],
  write: ['write_file'],
  edit: ['edit_file'],
  askUser: ['ask_user'],
  'vscode/askQuestions': ['ask_user'],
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
  artifact: ['plan_artifact'],
  output: ['output_register'],
  'vscode/memory': ['memory_read'],
  skill: ['skills', 'skill_read'],
  skills: ['skills', 'skill_read'],
  mcp: ['mcp', 'mcp__*'],
  MCP: ['mcp', 'mcp__*'],
  tool_search: ['tool_search'],
  runtimeContext: ['runtime_context'],
  rdcProbe: ['rdc_probe'],
  rdc_probe: ['rdc_probe'],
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

/** Tokens intentionally rejected (removed or renamed). No silent fallback. */
export const REJECTED_TOOL_TOKENS: Record<string, string> = {
  todo: 'Use canonical token "task" instead of removed token "todo".',
  search_codebase: 'Tool "search_codebase" was removed; use glob/grep.',
  bash: 'Use canonical token "shell" instead of removed token "bash".',
  handoff: 'Use declared continue buttons or token "subagent"; token "handoff" was removed.',
  agent: 'Use token "subagent" for delegated agents; token "agent" was removed.',
  agent_handoff: 'Use declared continue buttons; tool "agent_handoff" was removed.',
  rdcContext: 'Use canonical token "runtimeContext" instead of removed token "rdcContext".',
  rdc: 'Use canonical token "runtimeContext" instead of removed token "rdc".',
  rdc_context: 'Use tool id "runtime_context" instead of removed id "rdc_context".',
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
 * Fail-visible: unknown/removed tokens are reported, never silently ignored.
 */
export function diagnoseManifestToolTokens(tokens: string[]): ToolTokenDiagnostic[] {
  const diagnostics: ToolTokenDiagnostic[] = [];
  for (const raw of tokens) {
    const token = raw.trim();
    if (!token) continue;
    if (REJECTED_TOOL_TOKENS[token]) {
      diagnostics.push({ token, message: REJECTED_TOOL_TOKENS[token] });
      continue;
    }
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
