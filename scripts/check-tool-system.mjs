import { createRequire } from 'module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
require('./register-ts-source.cjs');

const repoRoot = process.cwd();

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function walkSourceFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'out' || entry.name === 'dist') continue;
      walkSourceFiles(full, out);
      continue;
    }
    if (
      /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.test.tsx')
    ) {
      out.push(full);
    }
  }
  return out;
}

async function checkToolSearchScope() {
  const { RuntimeToolAssembly } = require('../src/main/agent-runtime/orchestration/RuntimeToolAssembly.ts');
  const { resolveGpuToolCapabilities } = require('../src/main/gpu-tool/GpuToolCapabilities.ts');
  const assembly = new RuntimeToolAssembly({
    mcp: { getAgentTools: () => [] },
    subagentTools: { createSubagentTools: () => [] },
  });
  const gpuCapabilities = resolveGpuToolCapabilities({
    agentId: 'executor',
    accessCeiling: 'read-only',
    delegated: true,
    lease: 'delegated',
    orchestratorOnly: false,
    captureScope: false,
  });
  const { definitions, toolMap } = assembly.resolveRuntimeTools(
    'executor',
    ['tool_search', 'gpu', 'shell', 'read_file'],
    null,
    null,
    null,
    null,
    null,
    { accessCeiling: 'read-only', gpuCapabilities },
  );
  const expected = ['gpu', 'read_file', 'tool_search'];
  assert(
    definitions.length === expected.length &&
      toolMap.size === expected.length &&
      expected.every((name) => toolMap.has(name) && definitions.some((tool) => tool.name === name)),
    'RuntimeToolAssembly must apply the allowlist and access ceiling to the model and executor together',
  );
  const search = toolMap.get('tool_search');
  const results = await search.execute('scope', {});
  assert(
    results.details.total === toolMap.size &&
      results.details.matches.every((match) => toolMap.has(match.name)) &&
      results.details.matches.some((match) => match.name === 'gpu' && match.access === 'observe'),
    'tool_search must discover only admitted instances with their effective access',
  );
  toolMap.delete('read_file');
  const excluded = await search.execute('excluded', { query: 'read_file' });
  assert(excluded.details.total === 0, 'tool_search must honor later exclusions from the execution map');
}

async function main() {
  const {
    BUILTIN_AGENT_TOOL_IDS,
    CANONICAL_TOOL_TOKEN_EXPANSIONS,
    diagnoseManifestToolTokens,
  } = require('../src/shared/constants/agentToolTokens.ts');
  const { AGENT_WORKBENCH_TOOL_CATALOG } = require('../src/shared/constants/agentWorkbenchCatalog.ts');
  const {
    WORK_PROCESS_TOOL_DISPLAY_CATALOG,
  } = require('../src/renderer/features/transcript/workProcessToolCatalog.ts');
  const { parseAgentMarkdownStrict } = require('../src/main/settings/agent-manifests/agentManifestParse.ts');

  assert(
    BUILTIN_AGENT_TOOL_IDS.length === 60,
    `BUILTIN_AGENT_TOOL_IDS.length must be 60, got ${BUILTIN_AGENT_TOOL_IDS.length}`,
  );

  const builtinSet = new Set(BUILTIN_AGENT_TOOL_IDS);
  const workbenchIds = AGENT_WORKBENCH_TOOL_CATALOG.map((tool) => tool.id);
  const workbenchSet = new Set(workbenchIds);
  assert(workbenchSet.size === workbenchIds.length, 'AGENT_WORKBENCH_TOOL_CATALOG has duplicate ids');
  assert(
    builtinSet.size === workbenchSet.size &&
      [...builtinSet].every((id) => workbenchSet.has(id)) &&
      [...workbenchSet].every((id) => builtinSet.has(id)),
    `AGENT_WORKBENCH_TOOL_CATALOG ids must equal BUILTIN_AGENT_TOOL_IDS. missing=${[...builtinSet].filter((id) => !workbenchSet.has(id)).join(',')} extra=${[...workbenchSet].filter((id) => !builtinSet.has(id)).join(',')}`,
  );

  for (const id of BUILTIN_AGENT_TOOL_IDS) {
    assert(WORK_PROCESS_TOOL_DISPLAY_CATALOG[id], `WORK_PROCESS_TOOL_DISPLAY_CATALOG must cover ${id}`);
  }

  const scanRoots = [path.join(repoRoot, 'src'), path.join(repoRoot, 'scripts')];
  const registrationResidues = [];
  for (const root of scanRoots) {
    for (const file of walkSourceFiles(root)) {
      const relative = path.relative(repoRoot, file).replace(/\\/g, '/');
      if (relative === 'src/shared/constants/agentToolTokens.ts') continue;
      const source = fs.readFileSync(file, 'utf8');
      if (
        /name:\s*['"]search_codebase['"]/.test(source) ||
        /['"]search_codebase['"]\s*:\s*\{/.test(source) ||
        /register(?:Tool|ed)?\([^)]*search_codebase/.test(source) ||
        /tools?\.push\([^)]*search_codebase/.test(source)
      ) {
        registrationResidues.push(relative);
      }
    }
  }
  assert(
    registrationResidues.length === 0,
    `search_codebase tool registration residue found in: ${registrationResidues.join(', ')}`,
  );

  const agentManifestService = fs.readFileSync(
    path.join(repoRoot, 'src/main/settings/agent-manifests/AgentManifestService.ts'),
    'utf8',
  );
  assert(!agentManifestService.includes('createSeedDefinition'), 'AgentManifestService must not write user seeds');
  const generalPath = path.join(repoRoot, 'resources/agent-runtime/agents/general.agent.md');
  const generalManifest = fs.readFileSync(generalPath, 'utf8');
  const generalProfile = parseAgentMarkdownStrict(generalManifest, generalPath, 'general', 't', true);
  assert(generalProfile.ok, `General builtin manifest must parse: ${generalProfile.reason}`);
  assert(!generalManifest.includes('todo'), 'General builtin must not include todo');
  assert(!generalManifest.includes('search_codebase'), 'General builtin must not include search_codebase');
  assert(generalProfile.definition.tools.includes('knowledge'), 'General builtin must grant canonical knowledge token');
  assert(
    !/\bknowledge_(?:browse|search|read|compile|candidate_create)\b/.test(generalManifest),
    'General builtin must expose Knowledge via token expansion, not individual knowledge_* ids',
  );

  assert(
    Array.isArray(CANONICAL_TOOL_TOKEN_EXPANSIONS.task) && CANONICAL_TOOL_TOKEN_EXPANSIONS.task.includes('task_stop'),
    'CANONICAL_TOOL_TOKEN_EXPANSIONS.task must include task_stop',
  );
  assert(
    diagnoseManifestToolTokens(['bash', 'todo']).length === 2,
    'tokens outside the canonical table, tool ids, mcp__* and wildcards must be diagnosed as unknown',
  );
  assert(BUILTIN_AGENT_TOOL_IDS.includes('shell'), 'BUILTIN_AGENT_TOOL_IDS must include shell');
  assert(!BUILTIN_AGENT_TOOL_IDS.includes('bash'), 'BUILTIN_AGENT_TOOL_IDS must not include bash');

  assert(
    Array.isArray(CANONICAL_TOOL_TOKEN_EXPANSIONS.read) &&
      CANONICAL_TOOL_TOKEN_EXPANSIONS.read.includes('artifact_read') &&
      CANONICAL_TOOL_TOKEN_EXPANSIONS.read.includes('read_file') &&
      CANONICAL_TOOL_TOKEN_EXPANSIONS.read.includes('read_image'),
    'CANONICAL_TOOL_TOKEN_EXPANSIONS.read must include read_file, read_image, artifact_read',
  );
  assert(
    Array.isArray(CANONICAL_TOOL_TOKEN_EXPANSIONS['file-manage']) &&
      ['delete_file', 'move_file', 'copy_file', 'notebook_edit'].every((id) =>
        CANONICAL_TOOL_TOKEN_EXPANSIONS['file-manage'].includes(id),
      ),
    'CANONICAL_TOOL_TOKEN_EXPANSIONS.file-manage must cover delete/move/copy/notebook_edit',
  );
  assert(
    Array.isArray(CANONICAL_TOOL_TOKEN_EXPANSIONS['memory-write']) &&
      ['memory_write', 'memory_delete'].every((id) => CANONICAL_TOOL_TOKEN_EXPANSIONS['memory-write'].includes(id)),
    'CANONICAL_TOOL_TOKEN_EXPANSIONS.memory-write must cover memory_write/memory_delete',
  );
  const knowledgeTools = [
    'knowledge_browse',
    'knowledge_search',
    'knowledge_read',
    'knowledge_compile',
    'knowledge_candidate_create',
  ];
  assert(
    Array.isArray(CANONICAL_TOOL_TOKEN_EXPANSIONS.knowledge) &&
      knowledgeTools.every((id) => CANONICAL_TOOL_TOKEN_EXPANSIONS.knowledge.includes(id)),
    'CANONICAL_TOOL_TOKEN_EXPANSIONS.knowledge must expand to the five Knowledge tools',
  );
  for (const id of knowledgeTools) {
    assert(BUILTIN_AGENT_TOOL_IDS.includes(id), `BUILTIN_AGENT_TOOL_IDS must include ${id}`);
  }
  const investigationTools = ['investigation_read', 'investigation_write', 'investigation_list'];
  assert(
    Array.isArray(CANONICAL_TOOL_TOKEN_EXPANSIONS.investigation) &&
      investigationTools.every((id) => CANONICAL_TOOL_TOKEN_EXPANSIONS.investigation.includes(id)),
    'CANONICAL_TOOL_TOKEN_EXPANSIONS.investigation must expand to the Investigation tools',
  );
  for (const id of investigationTools) {
    assert(BUILTIN_AGENT_TOOL_IDS.includes(id), `BUILTIN_AGENT_TOOL_IDS must include ${id}`);
  }
  assert(
    !['knowledge_write', 'knowledge_promote', 'knowledge_update', 'knowledge_deprecate'].some((id) =>
      BUILTIN_AGENT_TOOL_IDS.includes(id),
    ),
    'persistent Knowledge write tools must not be registered as agent tools',
  );

  // 延迟加载工具的计量类别与 MCP 前缀规则。
  const sessionTypes = fs.readFileSync(path.join(repoRoot, 'src/shared/types/session.ts'), 'utf8');
  const categoryIds = /CONTEXT_CATEGORY_IDS\s*=\s*\[([\s\S]*?)\]\s*as const/.exec(sessionTypes)?.[1] ?? '';
  assert(categoryIds.includes("'deferred_tools'"), 'ContextCategoryId must include deferred_tools');

  const deferredTools = fs.readFileSync(
    path.join(repoRoot, 'src/main/agent-runtime/orchestration/deferredTools.ts'),
    'utf8',
  );
  assert(
    /export const MCP_TOOL_NAME_PREFIX\s*=\s*['"]mcp__['"]/.test(deferredTools),
    'deferredTools MCP_TOOL_NAME_PREFIX must be mcp__',
  );
  const { partitionDeferredTools } = require('../src/main/agent-runtime/orchestration/deferredTools.ts');
  const builtinPartition = partitionDeferredTools(
    BUILTIN_AGENT_TOOL_IDS.map((name) => ({ name })),
    new Set(),
  );
  assert(
    builtinPartition.deferred.length === 0 && builtinPartition.injected.length === BUILTIN_AGENT_TOOL_IDS.length,
    'every builtin tool is sent from the first request; only mcp__* tools are deferred',
  );
  const mcpManager = fs.readFileSync(path.join(repoRoot, 'src/main/agent-runtime/agent/MCPManager.ts'), 'utf8');
  assert(
    /return toolName\.startsWith\(['"]mcp__['"]\)/.test(mcpManager) || /startsWith\(['"]mcp__['"]\)/.test(mcpManager),
    'MCPManager isMCPTool must use mcp__ prefix',
  );
  assert(
    !fs.existsSync(path.join(repoRoot, 'src/main/agent-runtime/orchestration/mcpDeferredTools.ts')),
    'legacy mcpDeferredTools.ts must not exist (converged into deferredTools.ts)',
  );
  await checkToolSearchScope();

  const readFileTool = fs.readFileSync(
    path.join(repoRoot, 'src/main/agent-runtime/tools/primitives/ReadFileTool.ts'),
    'utf8',
  );
  assert(!readFileTool.includes('session-artifacts'), 'read_file must not gain a session-artifacts allow path');

  const contextManager = fs.readFileSync(path.join(repoRoot, 'src/main/agent-runtime/agent/ContextManager.ts'), 'utf8');
  assert(
    !contextManager.includes('ToolResultSummarizer') && contextManager.includes('CONTEXT_CANNOT_FIT'),
    'ContextManager must preserve original evidence and reject an unsafe window instead of truncating tool results',
  );

  const permissionPolicy = fs.readFileSync(
    path.join(repoRoot, 'src/main/agent-runtime/permissions/AgentPermissionPolicy.ts'),
    'utf8',
  );
  const artifactReadTool = fs.readFileSync(
    path.join(repoRoot, 'src/main/agent-runtime/tools/primitives/ArtifactReadTool.ts'),
    'utf8',
  );
  assert(
    !/effects:\s*\{[^}]*\breads\b/.test(artifactReadTool) && !/READ_ONLY_FILE_TOOLS/.test(permissionPolicy),
    'artifact_read reads session artifacts by URI and must not declare filesystem read effects (attachments auto-auth)',
  );

  const shellTool = fs.readFileSync(
    path.join(repoRoot, 'src/main/agent-runtime/tools/primitives/ShellTool.ts'),
    'utf8',
  );
  assert(!shellTool.includes('run_in_background'), 'shell must not declare a disabled run_in_background parameter');

  console.log('[tool-system] OK');
}

try {
  await main();
} catch (error) {
  console.error('[tool-system] FAILED');
  console.error(error);
  process.exitCode = 1;
}
