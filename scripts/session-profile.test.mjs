import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { profileSession, renderText } from './session-profile.mjs';

const SECRET = 'ARGUMENT-AND-MESSAGE-SENTINEL';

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
    agentId: 'rdc-debugger',
    status,
    messages: [{ role: 'user', content: SECRET, timestamp: 0 }, ...messages],
    createdAt: 1,
    completedAt: 2,
  });
}

function writeSession(root) {
  const dir = path.join(root, 'session');
  const investigation = path.join(dir, 'session-artifacts', 'investigation');
  fs.mkdirSync(path.join(investigation, 'records'), { recursive: true });
  const lines = [
    turnLine('turn_1', 'complete', [
      assistant(
        call('c1', 'subagent', capsule),
        call('c2', 'subagent', { ...capsule, profile: 'rdc-explorer' }),
        call('c3', 'knowledge_search', { query: SECRET }),
        call('c4', 'web_fetch', { url: SECRET }),
        call('c5', 'shell', {}),
      ),
      result('c1', 'subagent', `done ${SECRET}`, { details: { profile: 'rdc-analyst' } }),
      result('c2', 'subagent', `DELEGATION_CAPSULE_INVALID: ${SECRET}`, { isError: true }),
      result('c3', 'knowledge_search', 'hits'),
      result('c4', 'web_fetch', 'x', { isError: true, details: { code: 'WEB_FETCH_BLOCKED' } }),
      result('c5', 'shell', 'RDC_REPLAY_STALLED: replay stuck', { isError: true }),
    ]),
    turnLine('turn_2', 'complete', [
      assistant(call('c6', 'turn_complete', { disposition: 'completed' }), call('c7', 'shell', {})),
      result('c6', 'turn_complete', 'accepted', {
        details: {
          disposition: 'completed',
          closingReview: { verdict: 'unavailable', reused: false, errorCode: 'CLOSING_REVIEW_ROUTE_UNAVAILABLE' },
        },
      }),
      result('c7', 'shell', 'failed somehow', { isError: true }),
    ]),
  ];
  fs.writeFileSync(path.join(dir, 'session-context.jsonl'), `${lines.join('\n')}\n`);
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
  const scopeDir = path.join(root, scope);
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
      assistant(call('k1', 'knowledge_read'), call('k2', 'web_search'), call('k3', 'knowledge_read')),
      result('k1', 'knowledge_read', 'a'),
      result('k2', 'web_search', 'WEB_SEARCH_OFFLINE: no network', { isError: true }),
      result('k3', 'knowledge_read', 'b'),
    ],
    usage: { inputTokens: 1200 },
  });
  return dir;
}

test('profiles how a session was divided up, without any argument or message text', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-session-profile-'));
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
    ],
  );

  assert.equal(profile.delegations.length, 2);
  const [first, second] = profile.delegations;
  assert.equal(first.profile, 'rdc-analyst');
  assert.equal(second.profile, 'rdc-explorer');
  assert.equal(first.fields.goal.filled, true);
  assert.equal(first.fields.hypotheses.filled, false);
  assert.equal(first.fields.task.chars, 'inspect'.length);
  assert.deepEqual(first.negativePaths, { count: 2, withApplicableWhen: 1, withRecheckWhen: 1 });
  assert.deepEqual(first.acceptedFacts, { count: 2, withQualification: 1 });
  assert.deepEqual(first.result, { bytes: `done ${SECRET}`.length, isError: false });
  assert.deepEqual(second.result, {
    bytes: `DELEGATION_CAPSULE_INVALID: ${SECRET}`.length,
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
  assert.equal(failure('root', 'shell', 'RDC_REPLAY_STALLED'), 1);
  assert.equal(failure('root', 'shell', 'UNCODED'), 1);
  assert.equal(failure('subagent', 'web_search', 'WEB_SEARCH_OFFLINE'), 1);

  assert.equal(profile.llmCalls.compactionRequests, 1);
  assert.equal(profile.llmCalls.mainChainPeakInputTokens, 1500);

  assert.ok(!JSON.stringify(profile).includes(SECRET));
  assert.ok(!renderText(profile).includes(SECRET));
});

test('without llm-calls it reports the session alone', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-session-profile-'));
  const profile = profileSession(writeSession(root));
  assert.equal(profile.llmCalls, null);
  assert.equal(profile.toolCalls.subagent, null);
});

test('a malformed journal line fails naming the file and line', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-session-profile-'));
  const dir = writeSession(root);
  fs.appendFileSync(path.join(dir, 'session-context.jsonl'), '{not json\n');
  assert.throws(() => profileSession(dir), /session-context\.jsonl:3/);
});
