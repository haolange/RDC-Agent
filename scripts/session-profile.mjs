#!/usr/bin/env node
/**
 * How one investigation was divided up (docs/architecture/browser-qa-surface.md): from a local session directory, and
 * optionally its llm-calls snapshot directory, the turns and their closing reviews, every delegation capsule's shape,
 * knowledge and web tool calls, the investigation records by kind, failures by error code, approval cards and refused
 * calls by the mechanism that decided them, how often each scope read the same artifact or record, every compaction
 * card's token counts, and, with the snapshots, what the provider reported around each compaction and the main chain's
 * peak input.
 *
 * Calls a tool made itself (tool_script, `nestedExchanges`) are counted separately from the model's own calls. A
 * delegated child's nested calls are not recorded in its snapshots and are not counted.
 *
 * Reads only: `session-context.jsonl`, `conversation.jsonl`, `delegations/*.jsonl`,
 * `session-artifacts/investigation/{index.json,records/}` and the snapshots.
 * Output carries ids, tool and profile names, error codes, counts and byte sizes; no argument, message or tool-result
 * text leaves the session.
 *
 * Usage: node scripts/session-profile.mjs <session-dir> [<llm-calls dir>] [--json <file>]
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { nestedExchangesOf } from './lib/nestedCalls.mjs';
import { loadSnapshots, scopeKind } from './lib/requestSnapshots.mjs';
import { profileCompactions } from './lib/sessionCompactions.mjs';
import { failureCode, readApprovals, readDelegatedChildren, refusalOf } from './lib/sessionPermissions.mjs';

const nonBlank = z.string().min(1);
const looseObject = z.record(z.string(), z.unknown());

const messageSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('user') }).passthrough(),
  z
    .object({
      role: z.literal('assistant'),
      content: z.array(z.object({ type: z.string() }).passthrough()),
    })
    .passthrough(),
  z
    .object({
      role: z.literal('toolResult'),
      toolCallId: nonBlank,
      toolName: nonBlank,
      isError: z.boolean(),
      content: z.array(z.object({ type: z.string() }).passthrough()),
      details: z.unknown().optional(),
      nestedExchanges: z
        .array(
          z.object({
            call: z.object({ type: z.literal('toolCall'), id: nonBlank, name: nonBlank, arguments: looseObject }),
            result: z
              .object({
                toolCallId: nonBlank,
                toolName: nonBlank,
                isError: z.boolean(),
                content: z.array(z.object({ type: z.string() }).passthrough()),
                details: z.unknown().optional(),
              })
              .passthrough(),
          }),
        )
        .optional(),
    })
    .passthrough(),
]);

const turnSchema = z
  .object({
    turnId: nonBlank,
    agentId: z.string(),
    status: z.enum(['complete', 'stopped', 'error']),
    messages: z.array(messageSchema),
  })
  .passthrough();

const toolCallSchema = z
  .object({ type: z.literal('toolCall'), id: nonBlank, name: nonBlank, arguments: looseObject })
  .passthrough();

const indexSchema = z
  .object({
    artifacts: z.array(z.object({ artifactId: nonBlank, kind: nonBlank, status: z.string() }).passthrough()),
  })
  .passthrough();

const worldStateSchema = z.object({ kind: nonBlank, validity: nonBlank }).passthrough();

const KNOWLEDGE_WEB_TOOLS = [
  'knowledge_search',
  'knowledge_read',
  'knowledge_browse',
  'knowledge_compile',
  'web_search',
  'web_fetch',
];

const CAPSULE_FIELDS = [
  'goal',
  'task',
  'scope',
  'acceptedFacts',
  'hypotheses',
  'challengeRefs',
  'negativePaths',
  'inputArtifactRefs',
  'subjectIds',
  'outputRequirements',
  'stopConditions',
  'requiredSkillIds',
  'budget',
  'domainExtensions',
  'profile',
];

/** The argument that names what a read tool reads. */
const READ_TARGETS = { artifact_read: 'uri', investigation_read: 'artifactId' };

const add = (map, key, value = 1) => {
  map[key] = (map[key] ?? 0) + value;
};

function readJsonFile(file, schema) {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read ${file}: ${error.message}`, { cause: error });
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`Malformed ${file}: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  return parsed.data;
}

/** Every line of `session-context.jsonl`, checked at the boundary; a bad line names the file and its number. */
function readTurns(sessionDir) {
  const file = path.join(sessionDir, 'session-context.jsonl');
  if (!fs.existsSync(file)) throw new Error(`Not a session directory (no session-context.jsonl): ${sessionDir}`);
  const turns = [];
  fs.readFileSync(file, 'utf8')
    .split('\n')
    .forEach((line, index) => {
      if (!line.trim()) return;
      let value;
      try {
        value = JSON.parse(line);
      } catch (error) {
        throw new Error(`Malformed JSON at ${file}:${index + 1}: ${error.message}`, { cause: error });
      }
      const parsed = turnSchema.safeParse(value);
      if (!parsed.success)
        throw new Error(`Malformed turn at ${file}:${index + 1}: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
      turns.push(parsed.data);
    });
  return turns;
}

const textOf = (message) =>
  message.content
    .filter((block) => block.type === 'text')
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .join('\n');

/** Tool calls of a turn with their results, in call order. */
function callsOf(turn) {
  const results = new Map();
  for (const message of turn.messages) if (message.role === 'toolResult') results.set(message.toolCallId, message);
  const calls = [];
  for (const message of turn.messages) {
    if (message.role !== 'assistant') continue;
    for (const block of message.content) {
      if (block.type !== 'toolCall') continue;
      const call = toolCallSchema.safeParse(block);
      if (!call.success) throw new Error(`Malformed toolCall in turn ${turn.turnId}: ${call.error.issues[0]?.message}`);
      calls.push({ turnId: turn.turnId, call: call.data, result: results.get(call.data.id) ?? null });
    }
  }
  return calls;
}

/** The calls a turn's tools made themselves, in the shape `callsOf` returns. */
const nestedCallsOf = (turn) =>
  nestedExchangesOf(turn.messages).map(({ parentCallId, call, result }) => ({
    turnId: turn.turnId,
    parentCallId,
    call,
    result,
  }));

const filled = (value) => {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
};
const sizeOf = (value) => (typeof value === 'string' ? value.length : filled(value) ? JSON.stringify(value).length : 0);
const objects = (value) =>
  Array.isArray(value) ? value.filter((item) => item && typeof item === 'object' && !Array.isArray(item)) : [];

function describeDelegation({ turnId, call, result }) {
  const capsule = call.arguments;
  const resultProfile = typeof result?.details?.profile === 'string' ? result.details.profile : null;
  const profile = typeof capsule.profile === 'string' && capsule.profile.trim() ? capsule.profile : resultProfile;
  const negative = objects(capsule.negativePaths);
  const facts = objects(capsule.acceptedFacts);
  return {
    turnId,
    callId: call.id,
    profile,
    fields: Object.fromEntries(
      CAPSULE_FIELDS.map((field) => [field, { filled: filled(capsule[field]), chars: sizeOf(capsule[field]) }]),
    ),
    negativePaths: {
      count: negative.length,
      withApplicableWhen: negative.filter((item) => filled(item.applicableWhen)).length,
      withRecheckWhen: negative.filter((item) => filled(item.recheckWhen)).length,
    },
    acceptedFacts: {
      count: facts.length,
      withQualification: facts.filter((item) => filled(item.qualification)).length,
    },
    result: result
      ? {
          bytes: Buffer.byteLength(textOf(result), 'utf8'),
          isError: result.isError,
          ...(result.isError ? { code: failureCode(result) } : {}),
        }
      : null,
  };
}

/** The turn's last non-dry-run `turn_complete`, with every closing-review round it went through. */
function describeTurn(turn, calls, nestedCalls) {
  const completions = calls.filter(
    ({ call, result }) => call.name === 'turn_complete' && result?.details?.dryRun !== true,
  );
  const last = completions.at(-1);
  const reviews = completions.flatMap(({ result }) => {
    const review = result?.details?.closingReview;
    return review && typeof review === 'object' ? [review] : [];
  });
  const finalReview = reviews.at(-1);
  const disposition = last?.result?.details?.disposition ?? last?.call.arguments.disposition;
  return {
    turnId: turn.turnId,
    agentId: turn.agentId,
    status: turn.status,
    toolCalls: calls.length,
    nestedToolCalls: nestedCalls.length,
    disposition: typeof disposition === 'string' ? disposition : null,
    closingReview: {
      rounds: reviews.length,
      verdict: typeof finalReview?.verdict === 'string' ? finalReview.verdict : null,
      reused: typeof finalReview?.reused === 'boolean' ? finalReview.reused : null,
      errorCode: typeof finalReview?.errorCode === 'string' ? finalReview.errorCode : null,
    },
  };
}

function countTools(names) {
  const counts = Object.fromEntries(KNOWLEDGE_WEB_TOOLS.map((tool) => [tool, 0]));
  for (const name of names) if (name in counts) counts[name] += 1;
  return counts;
}

/** The calls made inside other calls, counted apart from the ones the model made itself. */
function describeNested(nested) {
  const byTool = {};
  for (const { call } of nested) add(byTool, call.name);
  return { total: nested.length, byTool, knowledgeWeb: countTools(nested.map(({ call }) => call.name)) };
}

/** The session's investigation index and the world states it names. */
function readInvestigation(sessionDir) {
  const root = path.join(sessionDir, 'session-artifacts', 'investigation');
  const indexFile = path.join(root, 'index.json');
  if (!fs.existsSync(indexFile)) return null;
  const { artifacts } = readJsonFile(indexFile, indexSchema);
  const byKind = {};
  const byStatus = {};
  const worldStateKinds = {};
  const worldStateValidities = {};
  for (const entry of artifacts) {
    add(byKind, entry.kind);
    add(byStatus, entry.status);
    if (entry.kind !== 'world_state') continue;
    const record = readJsonFile(path.join(root, 'records', `${entry.artifactId}.json`), worldStateSchema);
    add(worldStateKinds, record.kind);
    add(worldStateValidities, record.validity);
  }
  return {
    records: artifacts.length,
    byKind,
    byStatus,
    worldState: { kinds: worldStateKinds, validities: worldStateValidities },
  };
}

/** Tool calls of the subagent scopes in the snapshots with their results, each call once by id. */
function subagentCalls(snapshots, profiles) {
  const calls = new Map();
  const results = new Map();
  for (const snapshot of snapshots) {
    const scope = String(snapshot.sessionId ?? 'unknown');
    for (const message of snapshot.messages) {
      if (message.role === 'assistant' && Array.isArray(message.content))
        for (const block of message.content)
          if (block.type === 'toolCall' && block.id) calls.set(`${scope}\u0000${block.id}`, { scope, call: block });
      if (message.role === 'toolResult' && message.toolCallId) {
        const key = `${scope}\u0000${message.toolCallId}`;
        if (!results.has(key)) results.set(key, message);
      }
    }
  }
  return [...calls].map(([key, { scope, call }]) => ({
    session: scope,
    profile: profiles.get(scope) ?? null,
    call,
    result: results.get(key) ?? null,
  }));
}

function profileSnapshots(snapshots) {
  const byKind = {};
  let peak = null;
  for (const snapshot of snapshots) {
    const kind = scopeKind(snapshot);
    add(byKind, kind);
    const input = snapshot.usage?.inputTokens;
    if ((kind === 'root' || kind === 'subagent') && typeof input === 'number') peak = Math.max(peak ?? 0, input);
  }
  return {
    requests: snapshots.length,
    byKind,
    compactionRequests: byKind.compaction ?? 0,
    mainChainPeakInputTokens: peak,
  };
}

/** Rows counted by the values of `keys`, most frequent first. */
function countBy(rows, keys) {
  const groups = new Map();
  for (const row of rows) {
    const values = Object.fromEntries(keys.map((key) => [key, row[key]]));
    const id = JSON.stringify(values);
    groups.set(id, { ...values, count: (groups.get(id)?.count ?? 0) + 1 });
  }
  return [...groups.entries()].sort(([a, x], [b, y]) => y.count - x.count || a.localeCompare(b)).map(([, row]) => row);
}

/** Refused calls, each paired with the card that decided it; a refusal without a card was decided before any card. */
function profilePermissions(cards, calls) {
  const carded = new Set(cards.map((card) => card.callId));
  const refusals = calls.flatMap(({ scope, call, result }) => {
    const refusal = result?.isError ? refusalOf(result) : null;
    return refusal ? [{ scope, callId: call.id, tool: call.name, ...refusal, card: carded.has(call.id) }] : [];
  });
  return {
    approvals: {
      total: cards.length,
      byStatus: Object.fromEntries(countBy(cards, ['status']).map(({ status, count }) => [status, count])),
      groups: countBy(cards, ['scope', 'mechanism', 'tool', 'status', 'verdict', 'failedChecks', 'errorCode']),
      items: cards,
    },
    refusals: {
      total: refusals.length,
      byMechanism: Object.fromEntries(
        countBy(refusals, ['mechanism']).map(({ mechanism, count }) => [mechanism, count]),
      ),
      groups: countBy(refusals, ['scope', 'mechanism', 'tool', 'code', 'failedChecks', 'card']),
      items: refusals,
    },
  };
}

/** How often each session scope read each artifact or record, the most repeated first. */
function profileReads(calls) {
  const scopes = new Map();
  for (const { session, scope, call } of calls) {
    const target = call.arguments?.[READ_TARGETS[call.name]];
    if (typeof target !== 'string' || !target) continue;
    if (!scopes.has(session)) scopes.set(session, { session, scope, targets: {} });
    add(scopes.get(session).targets, target);
  }
  return [...scopes.values()].map(({ targets, ...row }) => {
    const repeated = Object.entries(targets).sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
    return {
      ...row,
      reads: repeated.reduce((sum, [, count]) => sum + count, 0),
      targets: repeated.length,
      mostRepeated: repeated
        .filter(([, count]) => count > 1)
        .slice(0, 5)
        .map(([target, count]) => ({ target, count })),
    };
  });
}

/** Profile one session; `llmCallsDir` is optional. */
export function profileSession(sessionDir, llmCallsDir) {
  if (!fs.existsSync(sessionDir) || !fs.statSync(sessionDir).isDirectory())
    throw new Error(`Not a directory: ${sessionDir}`);
  const turns = readTurns(sessionDir);
  const perTurn = turns.map((turn) => ({ turn, calls: callsOf(turn), nested: nestedCallsOf(turn) }));
  const rootCalls = perTurn.flatMap(({ calls }) => calls);
  const rootNested = perTurn.flatMap(({ nested }) => nested);
  const snapshots = llmCallsDir ? loadSnapshots([llmCallsDir]).snapshots : null;
  const children = readDelegatedChildren(sessionDir);
  const childCalls = snapshots
    ? subagentCalls(
        snapshots.filter((snapshot) => scopeKind(snapshot) === 'subagent'),
        new Map(children.map((child) => [child.childSessionId, child.profile])),
      )
    : null;
  const calls = [
    ...rootCalls.map(({ call, result }) => ({ session: 'root', scope: 'root', call, result })),
    ...rootNested.map(({ call, result }) => ({ session: 'root-nested', scope: 'root-nested', call, result })),
    ...(childCalls ?? []).map((item) => ({ ...item, scope: item.profile ?? 'subagent' })),
  ];
  const failures = calls
    .filter(({ result }) => result?.isError)
    .map(({ session, call, result }) => ({
      scope: session === 'root' || session === 'root-nested' ? session : 'subagent',
      tool: call.name,
      code: failureCode(result),
    }));
  return {
    sessionDir,
    llmCallsDir: llmCallsDir ?? null,
    turns: perTurn.map(({ turn, calls, nested }) => describeTurn(turn, calls, nested)),
    delegations: rootCalls.filter(({ call }) => call.name === 'subagent').map(describeDelegation),
    toolCalls: {
      root: countTools(rootCalls.map(({ call }) => call.name)),
      subagent: childCalls ? countTools(childCalls.map(({ call }) => call.name)) : null,
    },
    nestedCalls: describeNested(rootNested),
    investigation: readInvestigation(sessionDir),
    failures: countBy(failures, ['scope', 'tool', 'code']),
    ...profilePermissions(readApprovals(sessionDir, children), calls),
    reads: profileReads(calls),
    compactions: profileCompactions(sessionDir, snapshots, new Set(turns.map((turn) => turn.turnId))),
    llmCalls: snapshots ? profileSnapshots(snapshots) : null,
  };
}

const list = (counts) =>
  Object.entries(counts)
    .map(([key, count]) => `${key} ${count}`)
    .join('，') || '无';

const tokens = (value) => value ?? '无';

/** The compaction comparison as one Markdown table, so a report can carry it as printed. */
function renderCompactions(compactions) {
  const lines = [`压缩对照 ${compactions.length}`];
  if (compactions.length === 0) return lines;
  lines.push(
    '| 压缩结束（UTC） | 状态 | 卡片压缩前 | 前一次主链请求实报（输入 + 输出） | 卡片压缩后 | 后一次主链请求实报输入 | 偏差 |',
    '|---|---|---|---|---|---|---|',
  );
  for (const { settledAt, status, card, requestBefore, requestAfter, deviationPercent } of compactions)
    lines.push(
      `| ${settledAt} | ${status} | ${tokens(card.tokensBefore)} | ` +
        `${requestBefore ? `${tokens(requestBefore.inputTokens)} + ${tokens(requestBefore.outputTokens)}` : '无'} | ` +
        `${tokens(card.tokensAfter)} | ${tokens(requestAfter?.inputTokens)} | ` +
        `${deviationPercent === null ? '无' : `${deviationPercent > 0 ? '+' : ''}${deviationPercent}%`} |`,
    );
  return lines;
}

export function renderText(profile) {
  const lines = [`会话 ${profile.sessionDir}`, `回合 ${profile.turns.length}`];
  for (const turn of profile.turns) {
    const review = turn.closingReview;
    lines.push(
      `- ${turn.turnId} ${turn.agentId || '(无 agent)'} ${turn.status} 处置 ${turn.disposition ?? '无'} ` +
        `工具调用 ${turn.toolCalls} 嵌套 ${turn.nestedToolCalls} ` +
        `收尾复核 ${review.rounds} 轮 ${review.verdict ?? '无'}${review.errorCode ? ` ${review.errorCode}` : ''}${review.reused ? ' 复用' : ''}`,
    );
  }
  lines.push(`委派 ${profile.delegations.length}`);
  for (const item of profile.delegations) {
    const fields = Object.entries(item.fields)
      .filter(([, field]) => field.filled)
      .map(([name, field]) => `${name} ${field.chars}`)
      .join('，');
    const result = item.result
      ? `返回 ${item.result.bytes} 字节${item.result.isError ? ` 失败 ${item.result.code}` : ''}`
      : '无返回';
    lines.push(
      `- ${item.callId} → ${item.profile ?? '(未知 profile)'}；${fields}；negativePaths ${item.negativePaths.count}` +
        `（适用 ${item.negativePaths.withApplicableWhen}，重查 ${item.negativePaths.withRecheckWhen}）；` +
        `acceptedFacts ${item.acceptedFacts.count}（限定 ${item.acceptedFacts.withQualification}）；${result}`,
    );
  }
  lines.push(`知识与网页调用（root）：${list(profile.toolCalls.root)}`);
  if (profile.toolCalls.subagent) lines.push(`知识与网页调用（subagent）：${list(profile.toolCalls.subagent)}`);
  lines.push(
    `嵌套调用（工具内部发起，不计入上述模型调用）${profile.nestedCalls.total}：${list(profile.nestedCalls.byTool)}`,
  );
  if (profile.nestedCalls.total) lines.push(`知识与网页调用（嵌套）：${list(profile.nestedCalls.knowledgeWeb)}`);
  const investigation = profile.investigation;
  lines.push(
    investigation
      ? `调查记录 ${investigation.records}：${list(investigation.byKind)}；WorldState kind：${list(investigation.worldState.kinds)}；validity：${list(investigation.worldState.validities)}`
      : '调查记录：无',
  );
  lines.push(
    `失败：${profile.failures.map((row) => `${row.scope} ${row.tool} ${row.code} ${row.count}`).join('，') || '无'}`,
  );
  lines.push(`审批卡 ${profile.approvals.total}（${list(profile.approvals.byStatus)}）`);
  for (const row of profile.approvals.groups)
    lines.push(
      `- ${row.scope} ${row.mechanism} ${row.tool} ${row.status} ${row.count}` +
        `${row.failedChecks.length ? ` 未过 ${row.failedChecks.join('、')}` : ''}${row.errorCode ? ` ${row.errorCode}` : ''}`,
    );
  lines.push(`被拒调用 ${profile.refusals.total}（${list(profile.refusals.byMechanism)}）`);
  for (const row of profile.refusals.groups)
    lines.push(
      `- ${row.scope} ${row.mechanism} ${row.tool} ${row.code} ${row.count}` +
        `${row.failedChecks.length ? ` 未过 ${row.failedChecks.join('、')}` : ''}${row.card ? '' : '（未到审批卡）'}`,
    );
  for (const row of profile.reads)
    lines.push(
      `读取 ${row.scope} ${row.session === 'root' ? '' : row.session.split('::').at(-1)}：${row.reads} 次，${row.targets} 个对象` +
        `${row.mostRepeated.length ? `，重复最多 ${row.mostRepeated.map((item) => `${item.target} ×${item.count}`).join('，')}` : ''}`,
    );
  lines.push(...renderCompactions(profile.compactions));
  if (profile.llmCalls)
    lines.push(
      `请求 ${profile.llmCalls.requests}（${list(profile.llmCalls.byKind)}）；压缩 ${profile.llmCalls.compactionRequests} 次；` +
        `主链输入峰值 ${profile.llmCalls.mainChainPeakInputTokens ?? 'n/a'} token`,
    );
  return lines.join('\n');
}

function main(argv) {
  const positional = [];
  let jsonOut;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--json') jsonOut = argv[++index];
    else positional.push(argv[index]);
  }
  if (positional.length < 1 || positional.length > 2 || (argv.includes('--json') && !jsonOut)) {
    console.error('Usage: node scripts/session-profile.mjs <session-dir> [<llm-calls dir>] [--json <file>]');
    process.exit(2);
  }
  const profile = profileSession(positional[0], positional[1]);
  if (jsonOut) fs.writeFileSync(jsonOut, `${JSON.stringify(profile, null, 2)}\n`, 'utf8');
  console.log(renderText(profile));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
