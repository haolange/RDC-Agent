import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { profileSession, renderText } from './session-profile.mjs';

const SECRET = 'ARGUMENT-AND-MESSAGE-SENTINEL';

function profileFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-session-profile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const call = (id, name, args = {}) => ({ type: 'toolCall', id, name, arguments: args });
const assistant = (...content) => ({ role: 'assistant', content, timestamp: 1 });
const result = (id, name, text, extra = {}) => ({
  role: 'toolResult',
  toolCallId: id,
  toolName: name,
  isError: false,
  content: [{ type: 'text', text }],
  timestamp: 2,
  ...extra,
});

const capsule = {
  goal: `find ${SECRET}`,
  task: 'inspect',
  scope: 'draw 12',
  acceptedFacts: [
    { statement: SECRET, sourceRefs: [], qualification: 'seen once' },
    { statement: 'b', sourceRefs: [], qualification: '' },
  ],
  negativePaths: [
    { path: 'p', reason: 'r', applicableWhen: 'always', recheckWhen: '' },
    { path: 'q', reason: 'r', applicableWhen: '', recheckWhen: 'after patch' },
  ],
  outputRequirements: 'a table',
};

function turnLine(turnId, status, messages) {
  return JSON.stringify({
    turnId,
    userMessageId: 'u',
    assistantMessageId: 'a',
    branchId: 'b',
    agentId: 'gpu-debugger',
    status,
    messages: [{ role: 'user', content: SECRET, timestamp: 0 }, ...messages],
    createdAt: 1,
    completedAt: 2,
  });
}

const card = (id, extra) => ({
  approvalId: `approval-${id}`,
  status: 'approved',
  risk: 'medium',
  reason: SECRET,
  answer: SECRET,
  ...extra,
});
const step = (id, ...toolCalls) => ({
  id,
  kind: 'llm_turn',
  toolCalls: toolCalls.map(([callId, toolName, approval]) => ({ id: callId, toolName, argsPreview: SECRET, approval })),
});
const autoReview = (extra) => ({ reviewer: 'auto_review', reviewMethod: 'model', ...extra });

/** The conversation journal (a whole message, then a block patch) and one delegated child's journal. */
function writeTraces(dir) {
  const denied = card('p1', autoReview({ status: 'rejected', verdict: 'deny', failedChecks: ['authorized'] }));
  const conversation = [
    {
      id: 'a1',
      role: 'assistant',
      content: SECRET,
      createdAt: 1,
      updatedAt: 1,
      workTrace: {
        blocks: [
          step(
            'b1',
            ['p2', 'shell', card('p2', { status: 'pending' })],
            ['p3', 'web_fetch', card('p3', { sessionHost: SECRET })],
          ),
        ],
      },
    },
    {
      op: 'delta',
      id: 'a1',
      patch: { status: 'complete' },
      traceBlocks: {
        blockIds: ['b1', 'b2'],
        changedBlocks: [
          step(
            'b1',
            ['p2', 'shell', card('p2', { status: 'rejected' })],
            ['p3', 'web_fetch', card('p3', { sessionHost: SECRET })],
          ),
          // The child's card, mirrored in its parent's trace.
          step('b2', ['p1', 'shell', denied]),
        ],
      },
      updatedAt: 2,
    },
  ];
  fs.writeFileSync(
    path.join(dir, 'conversation.jsonl'),
    `${conversation.map((line) => JSON.stringify(line)).join('\n')}\n`,
  );
  const header = { parentToolCallId: 'c1', profile: 'executor', childSessionId: 'sess_a::subagent::s1', task: SECRET };
  const journal = [
    { kind: 'start', header },
    { kind: 'text', id: 'x1', cell: 'args:p1', revision: 1, set: SECRET },
    { kind: 'shape', id: 'x1', revision: 1, block: step('x1', ['p1', 'shell', { ...denied, status: 'pending' }]) },
    { kind: 'shape', id: 'x1', revision: 2, block: step('x1', ['p1', 'shell', denied]) },
    { kind: 'header', header },
  ];
  fs.mkdirSync(path.join(dir, 'delegations'));
  fs.writeFileSync(
    path.join(dir, 'delegations', 'c1.jsonl'),
    `${journal.map((line) => JSON.stringify(line)).join('\n')}\n{"kind":"torn`,
  );
}

function writeSession(root) {
  const dir = path.join(root, 'session');
  const investigation = path.join(dir, 'session-artifacts', 'investigation');
  fs.mkdirSync(path.join(investigation, 'records'), { recursive: true });
  const lines = [
    turnLine('turn_1', 'complete', [
      assistant(
        call('c1', 'subagent', capsule),
        call('c2', 'subagent', { ...capsule, profile: 'gpu-explorer' }),
        call('c3', 'knowledge_search', { query: SECRET }),
        call('c4', 'web_fetch', { url: SECRET }),
        call('c5', 'gpu', {}),
      ),
      result('c1', 'subagent', `done ${SECRET}`, { details: { profile: 'gpu-analyst' } }),
      result('c2', 'subagent', `refused ${SECRET}`, { isError: true, details: { code: 'DELEGATION_CAPSULE_INVALID' } }),
      result('c3', 'knowledge_search', 'hits'),
      result('c4', 'web_fetch', 'x', { isError: true, details: { code: 'WEB_FETCH_BLOCKED' } }),
      result('c5', 'gpu', 'replay stuck', { isError: true, details: { code: 'GPU_REPLAY_STALLED' } }),
    ]),
    turnLine('turn_2', 'complete', [
      assistant(call('c6', 'turn_complete', { disposition: 'completed' }), call('c7', 'gpu', {})),
      result('c6', 'turn_complete', 'accepted', {
        details: {
          disposition: 'completed',
          closingReview: { verdict: 'unavailable', reused: false, errorCode: 'CLOSING_REVIEW_ROUTE_UNAVAILABLE' },
        },
      }),
      // Recorded before results carried a code: the wording names one, and the profile does not read it.
      result('c7', 'gpu', 'GPU_REPLAY_STALLED: replay stuck', { isError: true }),
    ]),
    turnLine('turn_3', 'complete', [
      assistant(
        call('p2', 'shell', { command: SECRET }),
        call('p4', 'write_file', { path: SECRET }),
        call('r1', 'artifact_read', { uri: 'session://tool-outputs/ir.json' }),
        call('r2', 'artifact_read', { uri: 'session://tool-outputs/ir.json', textPointer: '/a' }),
        call('r3', 'investigation_read', { artifactId: 'claim-1' }),
      ),
      result('p2', 'shell', `refused. ${SECRET}`, { isError: true, details: { code: 'USER_DENIED' } }),
      result('p4', 'write_file', 'refused.', { isError: true, details: { code: 'TOOL_NOT_ALLOWED' } }),
      result('r1', 'artifact_read', 'x'),
      result('r2', 'artifact_read', 'x'),
      result('r3', 'investigation_read', 'x'),
    ]),
  ];
  fs.writeFileSync(path.join(dir, 'session-context.jsonl'), `${lines.join('\n')}\n`);
  writeTraces(dir);
  const entries = [
    ['w1', 'world_state', { kind: 'baseline', validity: 'valid' }],
    ['w2', 'world_state', { kind: 'experiment', validity: 'stale' }],
    ['w3', 'world_state', { kind: 'experiment', validity: 'valid' }],
    ['e1', 'evidence', { evidenceId: SECRET }],
  ];
  for (const [artifactId, , record] of entries)
    fs.writeFileSync(path.join(investigation, 'records', `${artifactId}.json`), JSON.stringify(record));
  fs.writeFileSync(
    path.join(investigation, 'index.json'),
    JSON.stringify({ artifacts: entries.map(([artifactId, kind]) => ({ artifactId, kind, status: 'ready' })) }),
  );
  return dir;
}

function writeSnapshot(root, { scope, turnId, callIndex, messages, usage }) {
  // RequestSnapshotStore keeps the original session ID in the manifest only.
  const scopeDir = path.join(root, scope.replace(/[^a-zA-Z0-9._-]/g, '-'));
  const turnDir = path.join(scopeDir, turnId);
  fs.mkdirSync(path.join(scopeDir, '.blobs'), { recursive: true });
  fs.mkdirSync(turnDir, { recursive: true });
  const ref = (value) => {
    const json = JSON.stringify(value);
    const hash = crypto.createHash('sha256').update(json).digest('hex');
    fs.writeFileSync(path.join(scopeDir, '.blobs', `${hash}.json`), json);
    return hash;
  };
  const base = `${String(callIndex).padStart(3, '0')}-call`;
  fs.writeFileSync(
    path.join(turnDir, `${base}.json`),
    JSON.stringify({
      id: base,
      createdAt: `2026-11-18T00:00:0${callIndex}.000Z`,
      sessionId: scope,
      turnId,
      callIndex,
      promptPlan: { segments: ref([]), systemPrompt: ref('') },
      messages: messages.map(ref),
      tools: ref([]),
      requestPlan: ref({}),
      controls: ref({}),
    }),
  );
  fs.writeFileSync(
    path.join(turnDir, `${base}.completion.meta`),
    JSON.stringify({ completedAt: `2026-11-18T00:00:0${callIndex}.500Z`, usage }),
  );
}

function writeSnapshots(root) {
  const dir = path.join(root, 'llm-calls');
  const user = { role: 'user', content: SECRET, timestamp: 0 };
  writeSnapshot(dir, {
    scope: 'sess_a',
    turnId: 'turn_1',
    callIndex: 1,
    messages: [user],
    usage: { inputTokens: 900 },
  });
  writeSnapshot(dir, {
    scope: 'sess_a',
    turnId: 'turn_1',
    callIndex: 2,
    messages: [user],
    usage: { inputTokens: 1500 },
  });
  writeSnapshot(dir, {
    scope: 'sess_a',
    turnId: 'compaction-handoff-1',
    callIndex: 3,
    messages: [user],
    usage: { inputTokens: 9000 },
  });
  writeSnapshot(dir, {
    scope: 'sess_a::subagent::s1',
    turnId: 'turn_1',
    callIndex: 4,
    messages: [
      user,
      assistant(
        call('k1', 'knowledge_read'),
        call('k2', 'web_search'),
        call('k3', 'knowledge_read'),
        call('p1', 'shell', { command: SECRET }),
      ),
      result('k1', 'knowledge_read', 'a'),
      result('k2', 'web_search', 'no network', { isError: true, details: { code: 'WEB_SEARCH_OFFLINE' } }),
      result('k3', 'knowledge_read', 'b'),
      result('p1', 'shell', `The action was not executed. ${SECRET}`, {
        isError: true,
        details: { code: 'AUTO_REVIEW_DENIED', failedChecks: [{ check: 'authorized', remedy: 'host-or-user' }] },
      }),
    ],
    usage: { inputTokens: 1200 },
  });
  return dir;
}

test('profiles how a session was divided up, without any argument or message text', (t) => {
  const root = profileFixture(t);
  const profile = profileSession(writeSession(root), writeSnapshots(root));

  assert.deepEqual(
    profile.turns.map(({ turnId, status, disposition, closingReview }) => ({
      turnId,
      status,
      disposition,
      verdict: closingReview.verdict,
      errorCode: closingReview.errorCode,
    })),
    [
      { turnId: 'turn_1', status: 'complete', disposition: null, verdict: null, errorCode: null },
      {
        turnId: 'turn_2',
        status: 'complete',
        disposition: 'completed',
        verdict: 'unavailable',
        errorCode: 'CLOSING_REVIEW_ROUTE_UNAVAILABLE',
      },
      { turnId: 'turn_3', status: 'complete', disposition: null, verdict: null, errorCode: null },
    ],
  );

  assert.equal(profile.delegations.length, 2);
  const [first, second] = profile.delegations;
  assert.equal(first.profile, 'gpu-analyst');
  assert.equal(second.profile, 'gpu-explorer');
  assert.equal(first.fields.goal.filled, true);
  assert.equal(first.fields.hypotheses.filled, false);
  assert.equal(first.fields.task.chars, 'inspect'.length);
  assert.deepEqual(first.negativePaths, { count: 2, withApplicableWhen: 1, withRecheckWhen: 1 });
  assert.deepEqual(first.acceptedFacts, { count: 2, withQualification: 1 });
  assert.deepEqual(first.result, { bytes: `done ${SECRET}`.length, isError: false });
  assert.deepEqual(second.result, {
    bytes: `refused ${SECRET}`.length,
    isError: true,
    code: 'DELEGATION_CAPSULE_INVALID',
  });

  assert.deepEqual(profile.toolCalls.root, {
    knowledge_search: 1,
    knowledge_read: 0,
    knowledge_browse: 0,
    knowledge_compile: 0,
    web_search: 0,
    web_fetch: 1,
  });
  assert.equal(profile.toolCalls.subagent.knowledge_read, 2);
  assert.equal(profile.toolCalls.subagent.web_search, 1);

  assert.equal(profile.investigation.records, 4);
  assert.deepEqual(profile.investigation.byKind, { world_state: 3, evidence: 1 });
  assert.deepEqual(profile.investigation.worldState, {
    kinds: { baseline: 1, experiment: 2 },
    validities: { valid: 2, stale: 1 },
  });

  const failure = (scope, tool, code) =>
    profile.failures.find((row) => row.scope === scope && row.tool === tool && row.code === code)?.count;
  assert.equal(failure('root', 'subagent', 'DELEGATION_CAPSULE_INVALID'), 1);
  assert.equal(failure('root', 'web_fetch', 'WEB_FETCH_BLOCKED'), 1);
  assert.equal(failure('root', 'gpu', 'GPU_REPLAY_STALLED'), 1);
  assert.equal(failure('root', 'gpu', 'UNCODED'), 1);
  assert.equal(failure('subagent', 'web_search', 'WEB_SEARCH_OFFLINE'), 1);

  assert.equal(profile.llmCalls.compactionRequests, 1);
  assert.equal(profile.llmCalls.mainChainPeakInputTokens, 1500);

  assert.ok(!JSON.stringify(profile).includes(SECRET));
  assert.ok(!renderText(profile).includes(SECRET));
});

/** Appends one assistant message whose trace holds the given compaction cards. */
function writeCompactions(dir, cards) {
  const blocks = cards.map(({ id, status = 'complete', at, before, after }) => ({
    id: `compaction-${id}`,
    kind: 'compaction',
    status,
    summary: SECRET,
    startedAt: at - 1,
    ...(status === 'running' ? {} : { completedAt: at }),
    compactionStats: { provenance: 'auto', tokensBefore: before, tokensAfter: after },
    toolCalls: [],
  }));
  const message = { id: 'a2', role: 'assistant', content: SECRET, createdAt: 3, updatedAt: 3, workTrace: { blocks } };
  fs.appendFileSync(path.join(dir, 'conversation.jsonl'), `${JSON.stringify(message)}\n`);
}

test('sets each compaction card beside what the main chain reported around it', (t) => {
  const root = profileFixture(t);
  const session = writeSession(root);
  const calls = path.join(root, 'llm-calls');
  const start = Date.parse('2026-11-18T00:00:00.000Z');
  const messages = [{ role: 'user', content: SECRET, timestamp: 0 }];
  const send = (scope, turnId, callIndex, inputTokens, outputTokens) =>
    writeSnapshot(calls, {
      scope,
      turnId,
      callIndex,
      messages,
      ...(inputTokens === undefined ? {} : { usage: { inputTokens, outputTokens } }),
    });
  send('sess_a', 'turn_1', 1, 180_000, 4_000);
  send('sess_a', 'compaction-handoff-1', 2, 150_000, 3_000);
  // Sent between the compaction and the next main-chain request, by a child and by another session.
  send('sess_a::subagent::s1', 'turn_1', 3, 9_000, 10);
  send('sess_b', 'turn_x', 4, 7_000, 10);
  // The first request after the compaction failed without a report; its retry is the one to compare to.
  send('sess_a', 'turn_1', 5);
  send('sess_a', 'turn_1', 6, 25_000, 500);
  send('sess_a', 'turn_2', 8, 200_000, 100);
  writeCompactions(session, [
    { id: 'late', at: start + 9_000, before: 201_000, after: 60_000 },
    { id: 'failed', status: 'error', at: start + 7_000, before: 190_000 },
    { id: 'first', at: start + 2_500, before: 240_000, after: 30_000 },
    { id: 'open', status: 'running', at: start + 9_500, before: 1 },
  ]);

  const profile = profileSession(session, calls);
  assert.deepEqual(
    profile.compactions.map(({ id, status, card: { tokensAfter }, requestBefore, requestAfter, deviationPercent }) => [
      id,
      status,
      tokensAfter,
      requestBefore?.inputTokens ?? null,
      requestAfter?.inputTokens ?? null,
      deviationPercent,
    ]),
    [
      ['compaction-first', 'complete', 30_000, 180_000, 25_000, 20],
      ['compaction-failed', 'error', null, 25_000, 200_000, null],
      // The session ended before another request, so there is nothing to compare to.
      ['compaction-late', 'complete', 60_000, 200_000, null, null],
    ],
  );
  const text = renderText(profile);
  assert.match(text, /\| complete \| 240000 \| 180000 \+ 4000 \| 30000 \| 25000 \| \+20% \|/u);
  assert.ok(!text.includes(SECRET) && !JSON.stringify(profile).includes(SECRET));

  // Without snapshots the cards still show; there is no report to set beside them.
  assert.deepEqual(
    profileSession(session).compactions.map(({ requestAfter, deviationPercent }) => [requestAfter, deviationPercent]),
    [
      [null, null],
      [null, null],
      [null, null],
    ],
  );
});

test('without llm-calls it reports the session alone', (t) => {
  const root = profileFixture(t);
  const profile = profileSession(writeSession(root));
  assert.equal(profile.llmCalls, null);
  assert.equal(profile.toolCalls.subagent, null);
});

test('groups approval cards and refused calls by the mechanism that decided them, and counts repeated reads', (t) => {
  const root = profileFixture(t);
  const { approvals, refusals, reads } = profileSession(writeSession(root), writeSnapshots(root));

  assert.deepEqual(
    approvals.items.map(({ callId, scope, mechanism, status }) => [callId, scope, mechanism, status]),
    [
      ['p1', 'executor', 'auto-review-model', 'rejected'],
      ['p2', 'root', 'user', 'rejected'],
      ['p3', 'root', 'network-host', 'approved'],
    ],
  );
  assert.deepEqual(approvals.byStatus, { rejected: 2, approved: 1 });
  assert.deepEqual(
    refusals.items.map(({ callId, scope, mechanism, code, failedChecks, card: carded }) => ({
      callId,
      scope,
      mechanism,
      code,
      failedChecks,
      carded,
    })),
    [
      { callId: 'p2', scope: 'root', mechanism: 'user', code: 'USER_DENIED', failedChecks: [], carded: true },
      { callId: 'p4', scope: 'root', mechanism: 'policy', code: 'TOOL_NOT_ALLOWED', failedChecks: [], carded: false },
      {
        callId: 'p1',
        scope: 'executor',
        mechanism: 'auto-review',
        code: 'AUTO_REVIEW_DENIED',
        failedChecks: ['authorized'],
        carded: true,
      },
    ],
  );
  assert.deepEqual(reads, [
    {
      session: 'root',
      scope: 'root',
      reads: 3,
      targets: 2,
      mostRepeated: [{ target: 'session://tool-outputs/ir.json', count: 2 }],
    },
  ]);
});

test('a malformed journal line fails naming the file and line', (t) => {
  const root = profileFixture(t);
  const dir = writeSession(root);
  fs.appendFileSync(path.join(dir, 'session-context.jsonl'), '{not json\n');
  assert.throws(() => profileSession(dir), /session-context\.jsonl:4/);
});

test('counts the calls a tool made itself apart from the calls the model made', (t) => {
  const root = profileFixture(t);
  const dir = path.join(root, 'session');
  fs.mkdirSync(dir, { recursive: true });
  const inner = (id, name, extra) => ({
    call: call(id, name, { query: SECRET }),
    result: result(id, name, SECRET, extra),
  });
  const nestedExchanges = [
    inner('s1/1', 'gpu'),
    inner('s1/2', 'knowledge_search'),
    inner('s1/3', 'gpu', { isError: true, details: { code: 'GPU_REPLAY_STALLED' } }),
  ];
  fs.writeFileSync(
    path.join(dir, 'session-context.jsonl'),
    `${turnLine('turn_1', 'complete', [
      assistant(call('s1', 'tool_script', { code: SECRET })),
      result('s1', 'tool_script', SECRET, { nestedExchanges }),
    ])}\n`,
  );

  const profile = profileSession(dir);
  assert.equal(profile.turns[0].toolCalls, 1);
  assert.equal(profile.turns[0].nestedToolCalls, 3);
  assert.equal(profile.toolCalls.root.knowledge_search, 0);
  assert.equal(profile.nestedCalls.total, 3);
  assert.deepEqual(profile.nestedCalls.byTool, { gpu: 2, knowledge_search: 1 });
  assert.equal(profile.nestedCalls.knowledgeWeb.knowledge_search, 1);
  assert.deepEqual(
    profile.failures.find((row) => row.code === 'GPU_REPLAY_STALLED'),
    { scope: 'root-nested', tool: 'gpu', code: 'GPU_REPLAY_STALLED', count: 1 },
  );
  assert.match(renderText(profile), /嵌套调用（工具内部发起，不计入上述模型调用）3：gpu 2/);
  assert.ok(!JSON.stringify(profile).includes(SECRET));
});
