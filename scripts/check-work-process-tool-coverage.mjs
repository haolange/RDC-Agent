import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('./register-ts-source.cjs');
const { translate } = require('../src/renderer/i18n/messages.ts');
const t = (key, params) => translate('zh-CN', key, params);

const { AGENT_WORKBENCH_TOOL_CATALOG } = require('../src/shared/constants/agentWorkbenchCatalog.ts');
const { BUILTIN_AGENT_TOOL_IDS } = require('../src/shared/constants/agentToolTokens.ts');
const {
  WORK_PROCESS_TOOL_DISPLAY_CATALOG,
  getToolFamily,
} = require('../src/renderer/features/transcript/workProcessToolCatalog.ts');
const { createToolRowForPresentation } = require('../src/renderer/features/transcript/workProcessToolRows.ts');

const fail = (message) => {
  console.error(`[work-process-tool-coverage] ${message}`);
  process.exit(1);
};

const assert = (condition, message) => {
  if (!condition) fail(message);
};

const now = 1_700_000_000_000;

const toolEnvelope = (text, details = {}, extra = {}) =>
  JSON.stringify({
    ok: true,
    data: {
      content: text ? [{ type: 'text', text }] : [],
      details,
    },
    duration_ms: 16,
    ...extra,
  });

const FIXTURES = {
  read_file: {
    argsPreview: JSON.stringify({ path: 'src/main/index.ts' }),
    resultPreview: toolEnvelope('     1→export {}\n     2→', {
      path: 'src/main/index.ts',
      totalLines: 12,
      offset: 1,
      limit: 2000,
      truncated: false,
    }),
  },
  artifact_read: {
    argsPreview: JSON.stringify({ uri: 'session://tool-outputs/call-1.json' }),
    resultPreview: toolEnvelope('Offloaded tool result', {
      artifactized: true,
      ref: 'session://tool-outputs/call-1.json',
      hash: 'aabbccddeeff00112233445566778899',
      summary: 'Offloaded tool result',
      uri: 'session://tool-outputs/call-1.json',
    }),
  },
  glob: {
    argsPreview: JSON.stringify({ pattern: '**/package.json' }),
    resultPreview: toolEnvelope('package.json\ntools/package.json', {
      pattern: '**/package.json',
      cwd: '.',
      matched: 2,
      truncated: false,
    }),
  },
  project_map: {
    argsPreview: JSON.stringify({ action: 'find', query: 'BasePass' }),
    resultPreview: toolEnvelope('1 match(es)\nShaders/BasePass.hlsl:12\tentry PSMain', { action: 'find', files: 3 }),
  },
  grep: {
    argsPreview: JSON.stringify({ pattern: 'export', path: 'src' }),
    resultPreview: toolEnvelope('src/index.ts:1: export const x = 1', {
      pattern: 'export',
      root: 'src',
      matchedFiles: 1,
      matchedLines: 1,
      truncated: false,
    }),
  },
  web_fetch: {
    argsPreview: JSON.stringify({ url: 'https://example.com' }),
    resultPreview: toolEnvelope('Status: 200 OK', {
      kind: 'fetch',
      url: 'https://example.com/',
      status: 200,
      statusText: 'OK',
      bytes: 1256,
      truncated: false,
    }),
  },
  web_search: {
    argsPreview: JSON.stringify({ query: 'renderdoc' }),
    resultPreview: toolEnvelope('Search query: renderdoc', {
      kind: 'search',
      provider: 'DuckDuckGo HTML',
      resultCount: 1,
      results: [{ title: 'RenderDoc', url: 'https://renderdoc.org/', snippet: 'Graphics debugger.' }],
    }),
  },
  shell: {
    argsPreview: JSON.stringify({ command: 'pnpm run typecheck' }),
    resultPreview: toolEnvelope('OK', {
      command: 'pnpm run typecheck',
      exitCode: 0,
      durationMs: 120,
      truncated: false,
      cwd: '.',
    }),
  },
  write_file: {
    argsPreview: JSON.stringify({ path: 'notes.md', content: 'hello' }),
    resultPreview: toolEnvelope('Created notes.md (5 bytes)', { path: 'notes.md', bytesWritten: 5, created: true }),
  },
  edit_file: {
    argsPreview: JSON.stringify({ path: 'src/foo.ts', old_text: 'a', new_text: 'b' }),
    resultPreview: toolEnvelope('Updated src/foo.ts', {
      path: 'src/foo.ts',
      oldLength: 1,
      newLength: 1,
      occurrence: 1,
      delta: 0,
    }),
  },
  delete_file: {
    argsPreview: JSON.stringify({ path: 'tmp.txt' }),
    resultPreview: toolEnvelope('Deleted tmp.txt', { path: 'tmp.txt' }),
  },
  move_file: {
    argsPreview: JSON.stringify({ source: 'a.txt', destination: 'b.txt' }),
    resultPreview: toolEnvelope('Moved a.txt → b.txt', { source: 'a.txt', destination: 'b.txt' }),
  },
  copy_file: {
    argsPreview: JSON.stringify({ source: 'a.txt', destination: 'b.txt' }),
    resultPreview: toolEnvelope('Copied a.txt → b.txt', { source: 'a.txt', destination: 'b.txt' }),
  },
  notebook_edit: {
    argsPreview: JSON.stringify({ notebook_path: 'notes.ipynb', cell_index: 0, new_source: 'print(1)' }),
    resultPreview: toolEnvelope('Updated notes.ipynb cell 0', { notebook_path: 'notes.ipynb', cell_index: 0 }),
  },
  git_status: {
    argsPreview: JSON.stringify({ cwd: '.' }),
    resultPreview: toolEnvelope('M README.md', { summary: 'M README.md', status: 'dirty' }),
  },
  git_diff: {
    argsPreview: JSON.stringify({ path: 'README.md' }),
    resultPreview: toolEnvelope('+ added line', { path: 'README.md' }),
  },
  git_log: {
    argsPreview: JSON.stringify({ limit: 5 }),
    resultPreview: toolEnvelope('abc123 message', { limit: 5 }),
  },
  git_add: {
    argsPreview: JSON.stringify({ path: 'README.md' }),
    resultPreview: toolEnvelope('Staged README.md', { path: 'README.md' }),
  },
  git_unstage: {
    argsPreview: JSON.stringify({ path: 'README.md' }),
    resultPreview: toolEnvelope('Unstaged README.md', { path: 'README.md' }),
  },
  git_commit: {
    argsPreview: JSON.stringify({ message: 'Update work process' }),
    resultPreview: toolEnvelope('[main abc123] Update work process', { message: 'Update work process' }),
  },
  task_list: {
    argsPreview: '{}',
    resultPreview: toolEnvelope('- Ship feature', { total: 1, tasks: [{ subject: 'Ship feature' }] }),
  },
  task_create: {
    argsPreview: JSON.stringify({ tasks: [{ subject: 'New task' }] }),
    resultPreview: toolEnvelope('Created task-1: New task', { ids: ['task-1'] }),
  },
  task_update: {
    argsPreview: JSON.stringify({ taskId: 'task-1', status: 'done' }),
    resultPreview: toolEnvelope('Updated task-1', { taskId: 'task-1' }),
  },
  task_get: {
    argsPreview: JSON.stringify({ taskId: 'task-1' }),
    resultPreview: toolEnvelope('New task', { taskId: 'task-1', subject: 'New task' }),
  },
  task_stop: {
    argsPreview: JSON.stringify({ taskId: 'task-1' }),
    resultPreview: toolEnvelope('Stopped task-1', { taskId: 'task-1', status: 'stopped' }),
  },
  turn_complete: {
    argsPreview: JSON.stringify({ disposition: 'completed' }),
    resultPreview: toolEnvelope('Turn completion recorded', { disposition: 'completed' }),
  },
  background_query: {
    argsPreview: JSON.stringify({ executionId: 'exec-1' }),
    resultPreview: toolEnvelope('running', { executionId: 'exec-1' }),
  },
  background_wait: {
    argsPreview: JSON.stringify({ executionId: 'exec-1' }),
    resultPreview: toolEnvelope('completed', { executionId: 'exec-1' }),
  },
  background_result: {
    argsPreview: JSON.stringify({ executionId: 'exec-1' }),
    resultPreview: toolEnvelope('result', { executionId: 'exec-1' }),
  },
  background_message: {
    argsPreview: JSON.stringify({ executionId: 'exec-1', body: 'data' }),
    resultPreview: toolEnvelope('queued', { executionId: 'exec-1' }),
  },
  background_cancel: {
    argsPreview: JSON.stringify({ executionId: 'exec-1' }),
    resultPreview: toolEnvelope('cancelled', { executionId: 'exec-1' }),
  },
  background_join: {
    argsPreview: JSON.stringify({ executionId: 'exec-1' }),
    resultPreview: toolEnvelope('joined', { executionId: 'exec-1' }),
  },
  subagent: {
    argsPreview: JSON.stringify({ profile: 'reviewer', prompt: 'Review this' }),
    resultPreview: toolEnvelope('Reviewed', { summary: 'Reviewed' }),
  },
  subagent_report: {
    argsPreview: JSON.stringify({ kind: 'progress', body: 'Evidence comparison completed.' }),
    resultPreview: toolEnvelope('Report queued', { messageId: 'message-1', sequence: 2 }),
  },
  memory_search: {
    argsPreview: JSON.stringify({ scope: 'project', query: 'project-notes' }),
    resultPreview: toolEnvelope('project-notes', { count: 1 }),
  },
  memory_read: {
    argsPreview: JSON.stringify({ scope: 'project', name: 'project-notes' }),
    resultPreview: toolEnvelope('note body', { name: 'project-notes' }),
  },
  memory_write: {
    argsPreview: JSON.stringify({
      scope: 'project',
      name: 'project-notes',
      description: 'd',
      type: 'project',
      content: 'c',
      approved: true,
    }),
    resultPreview: toolEnvelope('Wrote project-notes', { name: 'project-notes' }),
  },
  memory_delete: {
    argsPreview: JSON.stringify({ scope: 'project', name: 'project-notes', confirmed: true }),
    resultPreview: toolEnvelope('Deleted project-notes', { name: 'project-notes' }),
  },
  plan_artifact: {
    argsPreview: JSON.stringify({ title: 'Plan', summary: ['Goal'], content: '## Goal\nFind the drop.' }),
    planReview: {
      planId: 'plan-1',
      revision: 1,
      uri: 'session://plans/plan.md',
      hash: 'a'.repeat(64),
      title: 'Plan',
      summary: ['Goal'],
      sections: [{ heading: 'Goal', body: 'Find the drop.' }],
      status: 'awaiting',
      handoffOptions: [{ label: 'Execute with General', agent: 'general' }],
    },
    resultPreview: toolEnvelope('Awaiting plan review', { title: 'Plan' }),
  },
  output_register: {
    argsPreview: JSON.stringify({ path: 'qa-output.md', display_name: 'QA Output' }),
    resultPreview: toolEnvelope('Published output: QA Output', {
      path: 'qa-output.md',
      displayName: 'QA Output',
      sizeBytes: 1024,
    }),
  },
  tool_search: {
    argsPreview: JSON.stringify({ query: 'node_repl' }),
    resultPreview: toolEnvelope('node_repl.js', { total: 1, matches: [{ name: 'node_repl.js' }] }),
  },
  skills: {
    argsPreview: JSON.stringify({ query: 'lint' }),
    resultPreview: toolEnvelope('eslint', { total: 1, skills: ['eslint'] }),
  },
  skill_read: {
    argsPreview: JSON.stringify({ skill_id: 'baoyu-design' }),
    resultPreview: toolEnvelope('# Design\n\nFull body stays in raw.', {
      skillId: 'baoyu-design',
      description: 'Create polished design artifacts.',
      sourcePath: '/skills/baoyu-design/SKILL.md',
    }),
  },
  mcp: {
    argsPreview: JSON.stringify({ query: 'fs' }),
    resultPreview: toolEnvelope('filesystem', { servers: ['filesystem'] }),
  },
  runtime_context: {
    argsPreview: '{}',
    resultPreview: toolEnvelope('capture: demo.rdc', { capturePath: 'demo.rdc', available: true }),
  },
  gpu: {
    argsPreview: JSON.stringify({ action: 'doctor' }),
    resultPreview: toolEnvelope('{"action":"doctor","exitCode":0}', {
      action: 'doctor',
      exitCode: 0,
      truncated: false,
    }),
  },
  ask_user: {
    argsPreview: '1 question',
    userInputQuestions: [
      {
        questionId: 'continue',
        prompt: 'Continue?',
        options: [
          { optionId: 'yes', label: 'Yes' },
          { optionId: 'no', label: 'No' },
        ],
      },
    ],
    resultPreview: toolEnvelope('Yes', {
      answers: [{ questionId: 'continue', answer: 'Yes', selectedOptionId: 'yes' }],
    }),
  },
  mcp__filesystem__read_file: {
    argsPreview: JSON.stringify({ path: 'README.md' }),
    resultPreview: toolEnvelope('hello', { path: 'README.md' }),
  },
  read_image: {
    argsPreview: JSON.stringify({ path: 'captures/frame.png' }),
    resultPreview: toolEnvelope('Viewed image frame.png', {
      path: 'captures/frame.png',
      mimeType: 'image/png',
      bytes: 1200,
    }),
  },
  code_interpreter: {
    argsPreview: JSON.stringify({ code: 'print(1)' }),
    resultPreview: toolEnvelope('1', { command: 'python', language: 'python', exitCode: 0 }),
  },
  tool_script: {
    argsPreview: JSON.stringify({ code: 'return 1', description: 'Count draws' }),
    resultPreview: toolEnvelope('Return value:\n1', { calls: 1, failedCalls: 0, elapsedMs: 12 }),
  },
  knowledge_browse: {
    argsPreview: JSON.stringify({ spaceId: 'user' }),
    resultPreview: toolEnvelope('cards\t1\nuser:facts/sample.md\tfact\tdraft\tSample', { spaceId: 'user', count: 1 }),
  },
  knowledge_search: {
    argsPreview: JSON.stringify({ query: 'vulkan' }),
    resultPreview: toolEnvelope(
      '1 hits · semantic: unavailable (consent-denied)\n1. Sample · fact · draft · Lexical · user:facts/sample.md',
      {
        count: 1,
        cardIds: ['user:facts/sample.md'],
      },
    ),
  },
  knowledge_read: {
    argsPreview: JSON.stringify({ spaceId: 'user', relativePath: 'facts/sample.md' }),
    resultPreview: toolEnvelope('# Sample\n\nA fact.', {
      spaceId: 'user',
      relativePath: 'facts/sample.md',
      title: 'Sample',
    }),
  },
  knowledge_compile: {
    argsPreview: JSON.stringify({ query: 'vulkan', limit: 8 }),
    resultPreview: toolEnvelope('pack pack:abcd · 1 hits', { packId: 'pack:abcd', count: 1 }),
  },
  knowledge_candidate_create: {
    argsPreview: JSON.stringify({ title: 'New fact', type: 'fact', body: 'A fact.', explicitUserIntent: true }),
    resultPreview: toolEnvelope('Session candidate cand_1 created as lifecycle=candidate.', {
      candidateId: 'cand_1',
      lifecycle: 'candidate',
      persisted: false,
    }),
  },
  investigation_schema: {
    argsPreview: JSON.stringify({ kind: 'world_state' }),
    resultPreview: toolEnvelope('{"kind":"world_state","schema":{"type":"object"}}', {
      kind: 'world_state',
      schema: { type: 'object' },
    }),
  },
  investigation_read: {
    argsPreview: JSON.stringify({ artifactId: 'invart-1' }),
    resultPreview: toolEnvelope(
      'world_state\tdraft\tBaseline\ncontentRef\tsession://investigation/records/invart-1.json\ncontentHash\tsha256:abc\n{"worldStateId":"ws-1"}',
      {
        artifactId: 'invart-1',
        contentUri: 'session://investigation/records/invart-1.json',
        contentHash: 'sha256:abc',
      },
    ),
  },
  investigation_write: {
    argsPreview: JSON.stringify({
      kind: 'world_state',
      mission: 'debugger',
      title: 'Baseline',
      summary: 'ws',
      record: { worldStateId: 'ws-1' },
    }),
    resultPreview: toolEnvelope('invart-1\tworld_state\tdraft\tsha256:abc', {
      artifactId: 'invart-1',
      kind: 'world_state',
      status: 'draft',
    }),
  },
  investigation_list: {
    argsPreview: JSON.stringify({ kind: 'claim' }),
    resultPreview: toolEnvelope(
      'artifacts\t1\ninvart-1\tclaim\tdraft\tclaim-1\tsession://investigation/records/invart-1.json\tsha256:abc',
      { count: 1 },
    ),
  },
  present_ui: {
    argsPreview: JSON.stringify({
      surface: { root: 'frame', components: [{ id: 'frame', type: 'text', markdown: 'Frame time' }] },
    }),
    resultPreview: toolEnvelope(
      `session://surfaces/0123456789abcdef.json#sha256:${'a'.repeat(64)}\nPut this link alone in a paragraph of the final answer.`,
      { ok: true },
    ),
  },
};

const workbenchToolIds = AGENT_WORKBENCH_TOOL_CATALOG.map((tool) => tool.id);
const builtinIds = [...BUILTIN_AGENT_TOOL_IDS];
const missingFromCatalog = builtinIds.filter((id) => !workbenchToolIds.includes(id));
const extraInCatalog = workbenchToolIds.filter((id) => !builtinIds.includes(id));
assert(
  missingFromCatalog.length === 0,
  `AGENT_WORKBENCH_TOOL_CATALOG missing builtin ids: ${missingFromCatalog.join(', ')}`,
);
assert(extraInCatalog.length === 0, `AGENT_WORKBENCH_TOOL_CATALOG has unknown ids: ${extraInCatalog.join(', ')}`);
assert(new Set(workbenchToolIds).size === workbenchToolIds.length, 'AGENT_WORKBENCH_TOOL_CATALOG has duplicate ids');

const PLAN_REQUIRED_TOOLS = [...workbenchToolIds, 'mcp__filesystem__read_file'];
const allTools = [...new Set(PLAN_REQUIRED_TOOLS)];

const builtinIconEntries = builtinIds
  .filter((id) => id !== 'ask_user')
  .map((id) => [id, WORK_PROCESS_TOOL_DISPLAY_CATALOG[id]?.icon]);
for (const [id, icon] of builtinIconEntries) {
  assert(icon && icon !== 'tool', `${id} must map to a semantic Work Process icon`);
}
const builtinIcons = builtinIconEntries.map(([, icon]) => icon);
assert(
  new Set(builtinIcons).size === builtinIcons.length,
  `builtin Work Process icons must be unique, got duplicates among: ${builtinIcons.join(', ')}`,
);

for (const toolName of allTools) {
  const fixture = FIXTURES[toolName];
  assert(fixture, `missing fixture for ${toolName}`);

  if (!toolName.startsWith('mcp__') && toolName !== 'ask_user') {
    assert(WORK_PROCESS_TOOL_DISPLAY_CATALOG[toolName], `${toolName} missing display catalog entry`);
  }

  const row = createToolRowForPresentation(
    {
      id: `tool-${toolName}`,
      toolName,
      status: 'complete',
      userInputQuestions: fixture.userInputQuestions,
      planReview: fixture.planReview,
      argsPreview: fixture.argsPreview,
      resultPreview: fixture.resultPreview,
      startedAt: now,
      completedAt: now + 50,
    },
    t,
  );

  if (toolName === 'ask_user') {
    assert(row.type === 'userInput', 'ask_user should render as userInput row');
    assert(row.verb !== 'Asked user', 'ask_user should use localized semantic verb');
    assert(row.items.length > 0 && row.items[0].prompt.length > 0, 'ask_user should expose transcript question items');
    continue;
  }

  if (toolName === 'plan_artifact') {
    // Working shows the current revision as the plan card; a revision it replaced folds into one compact shell row.
    assert(row.type === 'planReview', 'the current plan revision should render as the plan card');
    assert(row.plan.status === 'awaiting' && row.plan.title === 'Plan', 'the plan card should carry the reviewed plan');
    const replaced = createToolRowForPresentation(
      {
        id: 'tool-plan_artifact-replaced',
        toolName,
        status: 'complete',
        argsPreview: fixture.argsPreview,
        planReview: { ...fixture.planReview, status: 'superseded' },
        startedAt: now,
        completedAt: now + 50,
      },
      t,
    );
    assert(replaced.type === 'tool', 'a replaced plan revision should render as a compact tool shell row');
    assert(replaced.target === 'Plan', 'plan shell row should name the plan title');
    assert(replaced.icon === 'plan-artifact', 'plan shell row should use the plan icon');
    continue;
  }

  assert(row.type === 'tool', `${toolName} should render as tool row`);
  assert(
    row.verb !== 'Called tool' && row.verb !== '已调用工具',
    `${toolName} should have a dedicated verb, got "${row.verb}"`,
  );
  assert(row.icon && row.icon !== 'tool', `${toolName} should have a semantic icon, got "${row.icon}"`);
  assert(row.groupKind && row.groupKind !== 'diagnostic', `${toolName} should have a semantic group`);
  assert(row.category.length > 0, `${toolName} should have a category`);
  assert(
    row.target.length > 0 || row.previewLines.length > 0 || Boolean(row.bodyText),
    `${toolName} should expose a target, preview or body`,
  );
  assert(
    ['file', 'search', 'shell', 'git', 'web', 'memory', 'skill', 'mcp', 'runtime', 'interpreter', 'generic'].includes(
      row.family,
    ),
    `${toolName} should expose a unified card family, got "${row.family}"`,
  );
  assert(row.family === getToolFamily(toolName), `${toolName} family should match getToolFamily()`);

  if (toolName.startsWith('mcp__')) {
    assert(row.target === 'filesystem/read_file', `dynamic MCP target should be server/tool, got "${row.target}"`);
    assert(row.groupKind === 'mcp', `dynamic MCP tool should be in mcp group, got "${row.groupKind}"`);
    assert(row.family === 'mcp', `dynamic MCP tools should use the mcp card family`);
  }

  if (toolName === 'glob') {
    assert(
      row.bodyText && /\d+ 个文件/.test(row.bodyText),
      `glob bodyText should be a file count, got "${row.bodyText}"`,
    );
    assert(row.bodyText !== '**/package.json', 'glob collapsed body must not be only the pattern');
    assert(row.bodyLines?.includes('package.json'), 'glob should expose path samples in bodyLines');
    assert(row.previewLines.includes('package.json'), 'glob previewLines should include matched paths');
  }

  if (toolName === 'grep') {
    assert(row.bodyText && /匹配/.test(row.bodyText), `grep bodyText should summarize matches, got "${row.bodyText}"`);
    assert(row.bodyText !== 'export' && row.bodyText !== 'src', 'grep collapsed body must not be only args');
    assert(
      row.previewLines.some((line) => line.includes('src/index.ts')),
      'grep preview should include match lines',
    );
  }

  if (toolName === 'read_file') {
    assert(row.pathChip === 'src/main/index.ts', `read_file keeps its path for the details, got "${row.pathChip}"`);
    assert(row.bodyText === '12 行', `read_file caption is only the line count, got "${row.bodyText}"`);
    assert(
      row.previewLines.some((line) => line.includes('export')),
      'read_file preview should include file content',
    );
  }

  if (toolName === 'artifact_read') {
    assert(
      !row.pathChip && !row.target.startsWith('session://'),
      `artifact_read shows no session:// address, got "${row.pathChip || row.target}"`,
    );
    assert(
      !row.chips?.some((chip) => /^[0-9a-f]{8,}$/i.test(chip)),
      `artifact_read shows no hash chip, got ${JSON.stringify(row.chips)}`,
    );
  }

  if (toolName === 'web_search') {
    assert(
      row.webPages?.length > 0 && row.webPages.every((page) => page.domain),
      'web_search lists results as page pills with domains',
    );
    assert(row.icon === 'web-search', 'web_search icon key must be webSearch');
  }

  if (toolName === 'web_fetch') {
    assert(
      row.webPages?.[0]?.domain === 'example.com',
      `web_fetch shows the page it read, got ${JSON.stringify(row.webPages)}`,
    );
    assert(
      row.diagnostics?.some(({ value }) => value === fixture.resultPreview) &&
        !row.bodyText &&
        !row.previewLines.length,
      'web_fetch keeps the complete HTTP receipt in copy diagnostics and out of the card',
    );
    assert(row.icon === 'web-fetch', 'web_fetch icon key must be webFetch');
    assert(row.verb === '已抓取', `web_fetch verb should be 已抓取, got "${row.verb}"`);
  }
}

// Coverage set is BUILTIN_AGENT_TOOL_IDS (currently 60) plus one MCP fixture.
console.log(`[work-process-tool-coverage] OK (${builtinIds.length} builtin + 1 MCP fixture)`);
