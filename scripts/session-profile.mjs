#!/usr/bin/env node
/**
 * How one investigation was divided up (docs/architecture/browser-qa-surface.md): from a local session directory, and
 * optionally its llm-calls snapshot directory, the turns and their closing reviews, every delegation capsule's shape,
 * knowledge and web tool calls, the investigation records by kind, failures by error code, and, with the snapshots,
 * compaction requests and the main chain's peak input.
 *
 * Reads only: `session-context.jsonl`, `session-artifacts/investigation/{index.json,records/}` and the snapshots.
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
import { loadSnapshots, scopeKind } from './lib/requestSnapshots.mjs';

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

/** A code at the very start of a result's text, as `CODE: message`. */
const LEADING_CODE = /^([A-Z][A-Z0-9]*_[A-Z0-9_]{1,125}):/u;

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

/** The tool's own `details.code`, else a `CODE:` prefix of the text, else UNCODED. */
function failureCode(result) {
  const code = result.details?.code;
  if (typeof code === 'string' && code) return code;
  return LEADING_CODE.exec(textOf(result))?.[1] ?? 'UNCODED';
}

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
function describeTurn(turn, calls) {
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

/** Tool calls and failures of the subagent scopes in the snapshots, each call once by id. */
function subagentActivity(snapshots) {
  const calls = new Map();
  const results = new Map();
  for (const snapshot of snapshots) {
    const scope = String(snapshot.sessionId ?? 'unknown');
    for (const message of snapshot.messages) {
      if (message.role === 'assistant' && Array.isArray(message.content))
        for (const block of message.content)
          if (block.type === 'toolCall' && block.id) calls.set(`${scope}\u0000${block.id}`, block.name);
      if (message.role === 'toolResult' && message.toolCallId) {
        const key = `${scope}\u0000${message.toolCallId}`;
        if (!results.has(key)) results.set(key, message);
      }
    }
  }
  const failures = [];
  for (const [key, name] of calls) {
    const result = results.get(key);
    if (result?.isError) failures.push({ scope: 'subagent', tool: name, code: failureCode(result) });
  }
  return { toolNames: [...calls.values()], failures };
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

function groupFailures(rows) {
  const counts = new Map();
  for (const row of rows) {
    const key = `${row.scope}\u0000${row.tool}\u0000${row.code}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts]
    .map(([key, count]) => {
      const [scope, tool, code] = key.split('\u0000');
      return { scope, tool, code, count };
    })
    .sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool) || a.code.localeCompare(b.code));
}

/** Profile one session; `llmCallsDir` is optional. */
export function profileSession(sessionDir, llmCallsDir) {
  if (!fs.existsSync(sessionDir) || !fs.statSync(sessionDir).isDirectory())
    throw new Error(`Not a directory: ${sessionDir}`);
  const turns = readTurns(sessionDir);
  const perTurn = turns.map((turn) => ({ turn, calls: callsOf(turn) }));
  const rootCalls = perTurn.flatMap(({ calls }) => calls);
  const snapshots = llmCallsDir ? loadSnapshots([llmCallsDir]).snapshots : null;
  const subagent = snapshots
    ? subagentActivity(snapshots.filter((snapshot) => scopeKind(snapshot) === 'subagent'))
    : null;
  const rootFailures = rootCalls
    .filter(({ result }) => result?.isError)
    .map(({ call, result }) => ({ scope: 'root', tool: call.name, code: failureCode(result) }));
  return {
    sessionDir,
    llmCallsDir: llmCallsDir ?? null,
    turns: perTurn.map(({ turn, calls }) => describeTurn(turn, calls)),
    delegations: rootCalls.filter(({ call }) => call.name === 'subagent').map(describeDelegation),
    toolCalls: {
      root: countTools(rootCalls.map(({ call }) => call.name)),
      subagent: subagent ? countTools(subagent.toolNames) : null,
    },
    investigation: readInvestigation(sessionDir),
    failures: groupFailures([...rootFailures, ...(subagent?.failures ?? [])]),
    llmCalls: snapshots ? profileSnapshots(snapshots) : null,
  };
}

const list = (counts) =>
  Object.entries(counts)
    .map(([key, count]) => `${key} ${count}`)
    .join('，') || '无';

export function renderText(profile) {
  const lines = [`会话 ${profile.sessionDir}`, `回合 ${profile.turns.length}`];
  for (const turn of profile.turns) {
    const review = turn.closingReview;
    lines.push(
      `- ${turn.turnId} ${turn.agentId || '(无 agent)'} ${turn.status} 处置 ${turn.disposition ?? '无'} ` +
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
  const investigation = profile.investigation;
  lines.push(
    investigation
      ? `调查记录 ${investigation.records}：${list(investigation.byKind)}；WorldState kind：${list(investigation.worldState.kinds)}；validity：${list(investigation.worldState.validities)}`
      : '调查记录：无',
  );
  lines.push(
    `失败：${profile.failures.map((row) => `${row.scope} ${row.tool} ${row.code} ${row.count}`).join('，') || '无'}`,
  );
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
