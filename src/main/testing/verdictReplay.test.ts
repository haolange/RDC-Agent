import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

/**
 * Runtime verdict replay (docs/architecture/browser-qa-surface.md). With RDC_VERDICT_REPLAY naming a session directory
 * (scripts/replay-verdicts.mjs sets it), this file replays that session and writes the report; otherwise it replays a
 * built-in fixture session and checks the verdicts, including one a changed rule flips.
 */
const request = process.env.RDC_VERDICT_REPLAY
  ? (JSON.parse(process.env.RDC_VERDICT_REPLAY) as {
      sessionDir: string;
      output: string;
      projectRoot?: string;
      rdcCatalog?: string;
      allTurns?: boolean;
    })
  : null;

const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-verdict-replay-'));
// The fixture reads no machine settings: user data and the user's ~/.rdc-agent both live in the temporary directory.
if (!request) process.env.RDC_AGENT_USER_DATA = path.join(isolated, 'user-data');
vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), getAppPath: () => process.cwd() } }));

const { appPathService } = await import('../runtime/AppPathService');
if (!request) appPathService.isolateUserRdcRoot(path.join(isolated, 'home', '.rdc-agent'));
const { readRdcCatalog, replaySession } = await import('./verdictReplay');

const projectRoot = path.join(isolated, 'project');
const sessionDir = path.join(isolated, 'session');
const policyFile = path.join(projectRoot, '.rdc-agent', 'policies', 'replay.policy.yml');
const catalogFile = path.join(isolated, 'tool_catalog.json');

const call = (id: string, name: string, args: Record<string, unknown>) => ({
  type: 'toolCall',
  id,
  name,
  arguments: args,
});
const errorResult = (toolCallId: string, toolName: string, code: string, text: string) => ({
  role: 'toolResult',
  toolCallId,
  toolName,
  content: [{ type: 'text', text }],
  details: { code },
  isError: true,
  timestamp: 1,
});
const turn = (turnId: string, agentId: string, calls: ReturnType<typeof call>[], results: object[]) => ({
  turnId,
  userMessageId: `${turnId}-user`,
  assistantMessageId: `${turnId}-assistant`,
  branchId: 'root',
  agentId,
  executionIdentity: { fingerprint: 'replay-fixture' },
  controls: { reasoningLevel: 'off', maxContextMode: false, fastModel: false },
  status: 'complete',
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'Investigate.' }], timestamp: 1 },
    {
      role: 'assistant',
      content: calls,
      model: 'fixture',
      provider: 'fixture',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      stopReason: 'toolUse',
      timestamp: 1,
    },
    ...results,
  ],
  createdAt: 1,
  completedAt: 2,
});

beforeAll(() => {
  if (request) return;
  fs.mkdirSync(path.dirname(policyFile), { recursive: true });
  fs.writeFileSync(policyFile, 'deniedTools:\n  - glob\n');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'session.json'), JSON.stringify({ sessionId: 'sess_replay' }));
  fs.writeFileSync(
    catalogFile,
    JSON.stringify({
      tools: [
        {
          name: 'rd.event.search_actions',
          input_schema: { type: 'object', properties: { query: { type: 'object' } }, required: ['query'] },
        },
      ],
    }),
  );
  // A read-only planner, then the executing Agent: admission, schema, policy, RDC catalog, a completion check that
  // needs the approved plan, and a tool that failed while it ran.
  const planning = turn(
    'turn-1',
    'analyzer',
    [
      call('c1', 'write_file', { path: 'a.txt', content: 'x' }),
      call('c2', 'read_file', {}),
      call('c3', 'glob', { pattern: '*.md' }),
    ],
    [
      errorResult('c1', 'write_file', 'TOOL_NOT_ALLOWED', 'write_file is not in the Agent tool set.'),
      errorResult('c2', 'read_file', 'TOOL_SCHEMA_VIOLATION', 'path is required'),
      errorResult('c3', 'glob', 'POLICY_DENIED', 'glob is in deniedTools.'),
    ],
  );
  const execution = turn(
    'turn-2',
    'general',
    [
      call('c4', 'rdc_probe', { action: 'probe', rdc: { operation: 'rd.event.find_nothing', args: {} } }),
      call('c5', 'turn_complete', { disposition: 'completed' }),
      call('c6', 'read_file', { path: 'missing.txt' }),
    ],
    [
      errorResult('c4', 'rdc_probe', 'TOOL_ARGUMENTS_INVALID', 'unknown operation rd.event.find_nothing'),
      errorResult('c5', 'turn_complete', 'MISSION_COMPLETION_DENIED', 'missing_report'),
      errorResult('c6', 'read_file', 'TOOL_EXECUTION_FAILED', 'ENOENT: no such file'),
    ],
  );
  fs.writeFileSync(
    path.join(sessionDir, 'session-context.jsonl'),
    [planning, execution].map((entry) => JSON.stringify(entry)).join('\n') + '\n',
  );
});

afterAll(() => {
  fs.rmSync(isolated, { recursive: true, force: true });
});

it.runIf(request)('replays the requested session', () => {
  const report = replaySession({
    sessionDir: request!.sessionDir,
    allTurns: request!.allTurns,
    projectRoot: request!.projectRoot ?? null,
    rdcCatalog: request!.rdcCatalog ? readRdcCatalog(request!.rdcCatalog) : null,
  });
  fs.writeFileSync(request!.output, JSON.stringify(report, null, 2));
});

it.runIf(!request)(
  're-judges recorded refusals with the current rules and reports the ones a rule change flips',
  () => {
    const replay = () =>
      replaySession({ sessionDir, allTurns: true, projectRoot, rdcCatalog: readRdcCatalog(catalogFile) });
    const rows = (report: ReturnType<typeof replay>) => Object.fromEntries(report.rows.map((row) => [row.callId, row]));

    const current = replay();
    expect(current.turns).toBe(2);
    const byId = rows(current);
    expect(byId.c1).toMatchObject({
      recorded: 'TOOL_NOT_ALLOWED',
      replay: { outcome: 'denied', code: 'TOOL_NOT_ALLOWED' },
    });
    expect(byId.c2).toMatchObject({ recorded: 'TOOL_SCHEMA_VIOLATION', changed: false });
    expect(byId.c3).toMatchObject({ recorded: 'POLICY_DENIED', replay: { code: 'POLICY_DENIED' }, changed: false });
    expect(byId.c4).toMatchObject({ recorded: 'TOOL_ARGUMENTS_INVALID', changed: false });
    expect(byId.c5).toMatchObject({ recordedKind: 'not-replayable', changed: null });
    expect(byId.c6).toMatchObject({ recordedKind: 'execution', changed: null });
    expect(current.counts).toMatchObject({ calls: 6, verdicts: 4, changed: 0, unchanged: 4, notReplayable: 1 });
    // The report names calls and codes only.
    expect(JSON.stringify(current)).not.toContain('a.txt');

    // The project drops its policy: the refused glob call would now run.
    fs.rmSync(policyFile);
    const relaxed = rows(replay());
    expect(relaxed.c3).toMatchObject({ replay: { outcome: 'allowed' }, changed: true });
    expect(relaxed.c1).toMatchObject({ changed: false });
  },
);
