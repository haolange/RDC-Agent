import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadSnapshots, profileRequests, renderMarkdown } from './request-cache-profile.mjs';

const SECRET_TEXT = 'USER-CONTENT-SENTINEL';
const core = { id: 'core:agent-loop.md', kind: 'core-contract', content: `core ${SECRET_TEXT}` };
const skill = { id: 'skill:gpu-operations', kind: 'preloaded-skill', content: 'method text' };
const permission = (revision) => ({
  id: 'runtime:permission',
  kind: 'runtime-fact',
  content: `Mode: auto\nRevision: ${revision}`,
});
const user = { role: 'user', content: `find the cause ${SECRET_TEXT}`, timestamp: 1 };
const call = (id) => ({
  role: 'assistant',
  content: [
    { type: 'thinking', redacted: true },
    { type: 'toolCall', id, name: 'gpu', arguments: { operation: 'texture.get_pixel', args: {} } },
  ],
  model: 'm',
  provider: 'p',
  usage: {},
  stopReason: 'toolUse',
  timestamp: 2,
});
const result = (id, text) => ({
  role: 'toolResult',
  toolCallId: id,
  toolName: 'gpu',
  isError: false,
  content: [{ type: 'text', text }],
  timestamp: 3,
});
const tail = { role: 'user', content: 'ephemeral hint', timestamp: 4 };

function snapshot(callIndex, { segments, messages, tools = [{ name: 'gpu' }], usage, redactions = [] }) {
  return {
    id: `llm-call-${callIndex}`,
    createdAt: `2026-11-18T00:00:0${callIndex}.000Z`,
    completedAt: `2026-11-18T00:00:0${callIndex}.500Z`,
    sessionId: 'sess_a',
    turnId: 'turn_1',
    callIndex,
    route: { providerId: 'chatgpt-account', modelId: 'gpt', protocol: 'OpenAIResponses' },
    promptPlan: { segments, systemPrompt: segments.map((segment) => segment.content).join('\n\n') },
    messages,
    tools,
    cache: { enabled: false },
    usage,
    redactions,
  };
}

/** A request as the store writes it: a manifest naming each part, the parts in the scope's `.blobs`. */
function storedManifest(scopeDir, request) {
  fs.mkdirSync(path.join(scopeDir, '.blobs'), { recursive: true });
  const ref = (value) => {
    const json = JSON.stringify(value);
    const hash = crypto.createHash('sha256').update(json).digest('hex');
    fs.writeFileSync(path.join(scopeDir, '.blobs', `${hash}.json`), json);
    return hash;
  };
  return {
    ...request,
    requestPlan: ref({ contextBudgetTokens: 100_000 }),
    promptPlan: { segments: ref(request.promptPlan.segments), systemPrompt: ref(request.promptPlan.systemPrompt) },
    messages: request.messages.map(ref),
    tools: ref(request.tools),
    controls: ref({}),
  };
}

function writeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-request-profile-'));
  const dir = path.join(root, 'sess_a', 'turn_1');
  fs.mkdirSync(dir, { recursive: true });
  const hash = (index) => [
    { path: `messages[${index}].content[0]`, reason: 'protected opaque reasoning', hash: `h${index}` },
  ];
  const requests = [
    snapshot(0, {
      segments: [core, skill, permission(1)],
      messages: [user],
      usage: { inputTokens: 1000, cacheReadTokens: 0 },
    }),
    snapshot(1, {
      segments: [core, skill, permission(1)],
      messages: [user, call('a'), result('a', 'x'.repeat(4000))],
      usage: { inputTokens: 2000, cacheReadTokens: 1000 },
      redactions: hash(1),
    }),
    snapshot(2, {
      segments: [core, skill, permission(1)],
      messages: [user, call('a'), result('a', 'x'.repeat(4000)), tail],
      usage: { inputTokens: 2100, cacheReadTokens: 0 },
      redactions: hash(1),
    }),
    snapshot(3, {
      segments: [core, skill, permission(1)],
      messages: [user, call('a'), result('a', 'x'.repeat(4000)), call('b'), result('b', 'y')],
      usage: { inputTokens: 2200, cacheReadTokens: 2000 },
      redactions: [...hash(1), ...hash(3)],
    }),
    snapshot(4, {
      segments: [core, skill, permission(2)],
      messages: [user, call('a'), result('a', 'x'.repeat(4000)), call('b'), result('b', 'y')],
      usage: { inputTokens: 2200, cacheReadTokens: 100 },
      redactions: [...hash(1), ...hash(3)],
    }),
    snapshot(5, {
      segments: [core, skill, permission(2)],
      tools: [{ name: 'gpu' }, { name: 'subagent' }],
      messages: [user],
      usage: { inputTokens: 900, cacheReadTokens: 0 },
    }),
  ];
  for (const { completedAt, usage, ...request } of requests) {
    const name = `${String(request.callIndex).padStart(3, '0')}-${request.id}`;
    fs.writeFileSync(
      path.join(dir, `${name}.json`),
      JSON.stringify(storedManifest(path.join(root, 'sess_a'), request)),
    );
    fs.writeFileSync(
      path.join(dir, `${name}.completion.meta`),
      JSON.stringify({ completedAt, usage: { ...usage, outputTokens: 0, estimated: false } }),
    );
  }
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ unrelated: true }));
  return root;
}

test('locates the first canonical difference between adjacent requests and keeps text out of the output', () => {
  const root = writeFixture();
  try {
    const { snapshots, ignoredFiles } = loadSnapshots([root]);
    assert.equal(ignoredFiles, 1);
    const { requests, summary } = profileRequests(snapshots);
    const regions = requests.map(
      (row) =>
        row.difference &&
        (row.difference.region === 'input' ? `input:${row.difference.fromEnd}` : row.difference.region),
    );
    assert.deepEqual(regions, [null, 'none', 'none', 'input:1', 'instructions', 'tools']);
    assert.equal(requests[4].difference.label, 'runtime:permission');
    assert.ok(requests[1].difference.coveredOfPrevious === 1);
    assert.equal(summary.all.toolChanges, 1);
    assert.equal(summary.all.firstDifference['input:previous-tail'], 1);
    assert.equal(summary.all.stablePrefixButUncached, 1);
    assert.equal(summary.all.cacheReadRatio, 3100 / 10400);
    assert.equal(summary.all.topToolResultBytes[0].tool, 'gpu');
    const serialized = JSON.stringify({ requests, summary }) + renderMarkdown(summary);
    assert.ok(!serialized.includes(SECRET_TEXT));
    assert.ok(!serialized.includes('xxxx'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('does not count an unfinished request as measured usage', () => {
  const { completedAt, usage, ...request } = snapshot(0, { segments: [core], messages: [user] });
  const { summary } = profileRequests([request]);
  assert.equal(summary.all.requests, 1);
  assert.equal(summary.all.inputTokens, null);
  assert.equal(summary.all.cacheReadTokens, null);
  assert.equal(summary.all.averageInputTokens, null);
});

test('rejects a malformed snapshot, or one stored whole in the earlier format, instead of skipping it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-request-profile-'));
  try {
    fs.writeFileSync(path.join(root, 'broken.json'), JSON.stringify({ promptPlan: {}, messages: [] }));
    assert.throws(() => loadSnapshots([root]), /Malformed request snapshot/);
    fs.writeFileSync(
      path.join(root, 'broken.json'),
      JSON.stringify(snapshot(0, { segments: [core], messages: [user] })),
    );
    assert.throws(() => loadSnapshots([root]), /Malformed request snapshot/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('keeps permission and closing reviews on their own chains, apart from the root turn', () => {
  const rules = { id: 'runtime:permission-review', kind: 'runtime-fact', content: 'review rules' };
  const authority = { id: 'runtime:permission-review-authority', kind: 'runtime-fact', content: 'plan authority' };
  const closingRules = { id: 'runtime:closing-review', kind: 'runtime-fact', content: 'closing rules' };
  const closing = (callIndex, materials, usage) => ({
    ...snapshot(callIndex, {
      segments: [closingRules],
      messages: [{ role: 'user', content: materials, timestamp: 1 }],
      tools: [],
      usage,
    }),
    turnId: `closing-review-${callIndex}`,
    cache: { enabled: true },
  });
  const review = (callIndex, action, usage) => ({
    ...snapshot(callIndex, {
      segments: [rules, authority],
      messages: [{ role: 'user', content: action, timestamp: 1 }],
      tools: [],
      usage,
    }),
    turnId: `permission-review-${callIndex}`,
    cache: { enabled: true },
  });
  const root = [
    snapshot(0, { segments: [core], messages: [user], usage: { inputTokens: 1000, cacheReadTokens: 0 } }),
    review(1, 'first action', { inputTokens: 300, cacheReadTokens: 0 }),
    snapshot(2, {
      segments: [core],
      messages: [user, call('a'), result('a', 'z')],
      usage: { inputTokens: 1100, cacheReadTokens: 1000 },
    }),
    review(3, 'second action', { inputTokens: 320, cacheReadTokens: 280 }),
    closing(4, 'first declaration', { inputTokens: 900, cacheReadTokens: 0 }),
    closing(5, 'second declaration', { inputTokens: 950, cacheReadTokens: 600 }),
  ];
  const { requests, summary } = profileRequests(root);
  const byKind = (kind) => requests.filter((row) => row.kind === kind);
  // The interleaved review is not the root's previous request, so the root turn stays append-only.
  assert.deepEqual(
    byKind('root').map((row) => row.difference && row.difference.region),
    [null, 'none'],
  );
  assert.deepEqual(
    byKind('permission-review').map((row) => row.difference && row.difference.region),
    [null, 'input'],
  );
  assert.equal(summary.byKind['permission-review'].cacheReadRatio, 280 / 620);
  assert.deepEqual(
    byKind('closing-review').map((row) => row.difference && row.difference.region),
    [null, 'input'],
  );
  assert.equal(summary.byKind['closing-review'].cacheReadRatio, 600 / 1850);
  assert.equal(summary.byKind.root.cacheReadRatio, 1000 / 2100);
});

test('reports a child execution apart from the root, by the scope id the snapshot keeps', () => {
  const segments = [core];
  const root = snapshot(1, { segments, messages: [user], usage: { inputTokens: 100, cacheReadTokens: 0 } });
  const child = {
    ...snapshot(2, { segments, messages: [user], usage: { inputTokens: 50, cacheReadTokens: 0 } }),
    sessionId: 'sess_a::subagent::verifier-1',
  };
  const { summary } = profileRequests([root, child]);
  assert.equal(summary.byKind.root.requests, 1);
  assert.equal(summary.byKind.subagent.requests, 1);
});

test('attributes uncached input to the request after a tool-list change and after a compaction', () => {
  const segments = [core];
  const handoff = (callIndex) => ({
    ...snapshot(callIndex, {
      segments: [{ id: 'runtime:compaction', kind: 'runtime-fact', content: 'summarize' }],
      messages: [{ role: 'user', content: 'transcript', timestamp: 1 }],
      tools: [],
      usage: { inputTokens: 4000, cacheReadTokens: 0 },
    }),
    turnId: `compaction-handoff-${callIndex}`,
  });
  const requests = [
    snapshot(0, { segments, messages: [user], usage: { inputTokens: 1000, cacheReadTokens: 0 } }),
    snapshot(1, {
      segments,
      messages: [user, call('a'), result('a', 'z')],
      usage: { inputTokens: 1100, cacheReadTokens: 1000 },
    }),
    // An MCP tool joined the list: the whole prefix is read again.
    snapshot(2, {
      segments,
      messages: [user, call('a'), result('a', 'z'), call('b'), result('b', 'y')],
      tools: [{ name: 'gpu' }, { name: 'mcp__docs__search' }],
      usage: { inputTokens: 1200, cacheReadTokens: 0 },
    }),
    handoff(3),
    snapshot(4, {
      segments,
      messages: [{ role: 'user', content: 'summary', timestamp: 5 }, user],
      tools: [{ name: 'gpu' }, { name: 'mcp__docs__search' }],
      usage: { inputTokens: 600, cacheReadTokens: 100 },
    }),
    snapshot(5, {
      segments,
      messages: [{ role: 'user', content: 'summary', timestamp: 5 }, user, call('c'), result('c', 'x')],
      tools: [{ name: 'gpu' }, { name: 'mcp__docs__search' }],
      usage: { inputTokens: 700, cacheReadTokens: 600 },
    }),
  ];
  const { requests: rows, summary } = profileRequests(requests);
  assert.deepEqual(
    rows.filter((row) => row.kind === 'root').map((row) => row.afterCompaction),
    [false, false, false, true, false],
  );
  assert.deepEqual(summary.all.uncachedAfterToolChange, { requests: 1, tokens: 1200 });
  assert.deepEqual(summary.all.uncachedAfterCompaction, { requests: 1, tokens: 500 });
  assert.equal(summary.byKind.compaction.requests, 1);
  assert.equal(summary.byKind.compaction.busyMs, 500);
  const markdown = renderMarkdown(summary);
  assert.match(markdown, /工具列表变化后的请求：1 次，未命中缓存的输入 1200 token/);
  assert.match(markdown, /压缩后的请求：1 次，未命中缓存的输入 500 token；压缩：1 次，耗时 1s/);
  assert.ok(!markdown.includes(SECRET_TEXT));
});

test('splits uncached stable prefixes by the gap before them and counts repeated and failed tool calls', () => {
  const segments = [core];
  const failed = {
    ...result('c', `replay ${SECRET_TEXT} did not answer`),
    isError: true,
    details: { code: 'GPU_REPLAY_STALLED' },
  };
  const at = (callIndex, createdAt, options) => ({
    ...snapshot(callIndex, { segments, ...options }),
    createdAt,
    completedAt: createdAt,
  });
  const requests = [
    at(0, '2026-11-18T00:00:00.000Z', { messages: [user], usage: { inputTokens: 1000, cacheReadTokens: 0 } }),
    // Ten minutes later: the same prefix, and nothing of it was read from the cache.
    at(1, '2026-11-18T00:10:00.000Z', {
      messages: [user, call('a'), result('a', 'z')],
      usage: { inputTokens: 1100, cacheReadTokens: 0 },
    }),
    // Seconds later: the same prefix missed again, for some other reason.
    at(2, '2026-11-18T00:10:05.000Z', {
      messages: [user, call('a'), result('a', 'z'), call('b'), result('b', 'z'), call('c'), failed],
      usage: { inputTokens: 1300, cacheReadTokens: 0 },
    }),
  ];
  const { summary } = profileRequests(requests);
  assert.equal(summary.all.stablePrefixButUncached, 2);
  assert.equal(summary.all.stablePrefixButUncachedAfterFiveMinutes, 1);
  assert.deepEqual(summary.byKind.root.toolActivity, {
    calls: 3,
    repeatedCalls: 2,
    topRepeated: [{ name: 'gpu', count: 2 }],
    failedCalls: 1,
    topFailures: [{ name: 'gpu GPU_REPLAY_STALLED', count: 1 }],
  });
  const markdown = renderMarkdown(summary);
  assert.match(markdown, /前缀稳定但未命中：2 次，其中距上一次请求 5 分钟以上（缓存过期）1 次/);
  assert.match(markdown, /工具调用：3 次；参数完全相同的重复调用 2 次（gpu 2）；失败 1 次（gpu GPU_REPLAY_STALLED 1）/);
  assert.ok(!markdown.includes(SECRET_TEXT));
});

test('groups a failed tool result by its details.code, never by a code in its text', () => {
  const failed = (id, details) => ({ ...result(id, `GPU_TEXT_CODE: ${SECRET_TEXT}`), isError: true, details });
  const messages = [user, call('a'), failed('a', { code: 'TOOL_DETAILS_CODE' }), call('b'), failed('b')];
  const { summary } = profileRequests([snapshot(0, { segments: [core], messages, usage: {} })]);
  assert.deepEqual(summary.all.toolActivity.topFailures, [
    { name: 'gpu TOOL_DETAILS_CODE', count: 1 },
    { name: 'gpu UNCODED', count: 1 },
  ]);
});

test('counts the calls tools made themselves from a session journal, apart from the request calls', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-request-profile-'));
  try {
    const exchange = (id, extra = {}) => ({
      call: { type: 'toolCall', id, name: 'gpu', arguments: { operation: 'texture.get_pixel', args: {} } },
      result: { ...result(id, SECRET_TEXT), ...extra },
    });
    const script = {
      ...result('s', 'done'),
      toolName: 'tool_script',
      nestedExchanges: [exchange('s/1'), exchange('s/2', { isError: true, details: { code: 'GPU_REPLAY_STALLED' } })],
    };
    fs.writeFileSync(path.join(root, 'session-context.jsonl'), `${JSON.stringify({ messages: [user, script] })}\n`);
    const requests = [snapshot(0, { segments: [core], messages: [user, call('s')], usage: {} })];

    const { summary } = profileRequests(requests, [root]);
    assert.equal(summary.all.toolActivity.calls, 1);
    assert.deepEqual(summary.nestedToolActivity, {
      calls: 2,
      repeatedCalls: 1,
      topRepeated: [{ name: 'gpu', count: 1 }],
      failedCalls: 1,
      topFailures: [{ name: 'gpu GPU_REPLAY_STALLED', count: 1 }],
    });
    assert.match(renderMarkdown(summary), /嵌套调用（工具内部发起，不计入上述模型调用）：2 次/);
    assert.equal(profileRequests(requests).summary.nestedToolActivity, null);
    assert.throws(() => profileRequests(requests, [path.join(root, 'absent')]), /Not a session directory/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
