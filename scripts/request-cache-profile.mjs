#!/usr/bin/env node
/**
 * Profile recorded provider request snapshots (`<userData>/state/llm-calls/...`).
 *
 * A request is stored as a manifest, `<scope>/<turn>/NNN-<id>.json`, that names its large parts (each message, the
 * prompt segments and system prompt, tools, plan and controls) by the sha256 of their JSON; the parts are files of
 * `<scope>/.blobs/`. Each part is checked against its name as it is read.
 *
 * For each request it reports how the input is composed (instructions by segment kind,
 * tool schemas, history by message category) and, against the previous request of the
 * same scope, where the canonical request first differs. The canonical order is the
 * order a provider builds the cached prefix from: tools, then instructions, then input.
 * A main-chain request that follows a compaction in its scope is marked, so the input a
 * tool-list change or a compaction left uncached can be told apart from the rest; a stable
 * prefix that still missed is split by how long after the previous request it started
 * (five minutes or more is an expired cache). Across each scope's requests it also counts
 * tool calls repeated with identical arguments and failed tool results by error code.
 *
 * Output carries sizes, hashes, segment/tool names and record identifiers only; no
 * prompt, message or tool-result text leaves the snapshot.
 *
 * Usage: node scripts/request-cache-profile.mjs <llm-calls dir>... [--json <file>]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const utf8Bytes = (text) => Buffer.byteLength(text, 'utf8');
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
const estimateTokens = (text) => Math.ceil(text.length / 4);

const PART_REF = /^[0-9a-f]{64}$/u;
/** Directories of a request store that hold no manifests: the parts, and a clear that has not finished. */
const SKIPPED_DIRECTORIES = new Set(['.blobs', '.cleared']);

function isSnapshot(value) {
  return Boolean(value) && typeof value === 'object' && 'promptPlan' in value && 'messages' in value;
}

const isRef = (value) => typeof value === 'string' && PART_REF.test(value);

/** A manifest names every part by hash; a request stored whole, in the earlier format, is malformed. */
function assertSnapshot(value, file) {
  const plan = value.promptPlan;
  if (
    !plan ||
    !isRef(plan.segments) ||
    !isRef(plan.systemPrompt) ||
    !Array.isArray(value.messages) ||
    !value.messages.every(isRef) ||
    !isRef(value.tools) ||
    !isRef(value.requestPlan) ||
    !isRef(value.controls) ||
    typeof value.callIndex !== 'number' ||
    typeof value.createdAt !== 'string'
  ) {
    throw new Error(`Malformed request snapshot: ${file}`);
  }
}

function listJsonFiles(root) {
  const files = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) visit(full);
      } else if (entry.isFile() && entry.name.endsWith('.json')) files.push(full);
    }
  };
  visit(root);
  return files;
}

/** Reads parts by file, once each: a scope's requests share most of them. */
function partReader() {
  const parts = new Map();
  return (scopeDir, hash) => {
    const file = path.join(scopeDir, '.blobs', `${hash}.json`);
    if (parts.has(file)) return parts.get(file);
    const source = fs.readFileSync(file, 'utf8');
    if (crypto.createHash('sha256').update(source).digest('hex') !== hash) {
      throw new Error(`Request part does not hold the content its name records: ${file}`);
    }
    const value = JSON.parse(source);
    parts.set(file, value);
    return value;
  };
}

/** The request a manifest describes, its parts read from its scope's `.blobs`. */
function resolveSnapshot(manifest, file, readPart) {
  const scopeDir = path.dirname(path.dirname(file));
  const part = (hash) => readPart(scopeDir, hash);
  return {
    ...manifest,
    requestPlan: part(manifest.requestPlan),
    promptPlan: {
      ...manifest.promptPlan,
      segments: part(manifest.promptPlan.segments),
      systemPrompt: part(manifest.promptPlan.systemPrompt),
    },
    messages: manifest.messages.map(part),
    tools: part(manifest.tools),
    controls: part(manifest.controls),
  };
}

const completionFields = z.object({
  completedAt: z.string(),
  usage: z
    .object({
      inputTokens: z.number().optional(),
      cacheReadTokens: z.number().optional(),
      outputTokens: z.number().optional(),
    })
    .optional(),
});

function readCompletion(snapshotFile) {
  const file = snapshotFile.replace(/\.json$/u, '.completion.meta');
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    return completionFields.parse(JSON.parse(source));
  } catch {
    throw new Error(`Malformed request completion: ${file}`);
  }
}

/** Read every request under the given roots, with its parts; other JSON files are counted, not parsed further. */
export function loadSnapshots(roots) {
  const snapshots = [];
  let ignoredFiles = 0;
  const readPart = partReader();
  for (const root of roots) {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`Not a directory: ${root}`);
    for (const file of listJsonFiles(root)) {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!isSnapshot(value)) {
        ignoredFiles += 1;
        continue;
      }
      assertSnapshot(value, file);
      const snapshot = resolveSnapshot(value, file, readPart);
      const completion = readCompletion(file);
      snapshots.push(completion ? { ...snapshot, ...completion } : snapshot);
    }
  }
  return { snapshots, ignoredFiles };
}

function redactionHashes(snapshot) {
  const hashes = new Map();
  for (const entry of snapshot.redactions ?? []) if (entry.hash) hashes.set(entry.path, entry.hash);
  return hashes;
}

function canonicalBlock(block, blockPath, hashes) {
  switch (block?.type) {
    case 'text':
      return { type: 'text', text: block.text, ...(block.phase ? { phase: block.phase } : {}) };
    case 'toolCall':
      return { type: 'toolCall', id: block.id, name: block.name, arguments: block.arguments };
    case 'thinking':
      return { type: 'thinking', hash: hashes.get(blockPath) ?? sha(JSON.stringify(block)) };
    case 'image':
      return {
        type: 'image',
        hash: hashes.get(blockPath) ?? hashes.get(`${blockPath}.data`) ?? sha(String(block.data ?? '')),
        byteLength: block.byteLength ?? String(block.data ?? '').length,
      };
    default:
      return { type: String(block?.type ?? 'unknown'), hash: sha(JSON.stringify(block)) };
  }
}

/** The wire-relevant projection of one message; timestamps, usage and diagnostics never reach a provider. */
function canonicalMessage(message, index, hashes) {
  const blocks = (content) =>
    typeof content === 'string'
      ? content
      : (content ?? []).map((block, blockIndex) =>
          canonicalBlock(block, `messages[${index}].content[${blockIndex}]`, hashes),
        );
  if (message.role === 'toolResult') {
    return {
      role: 'toolResult',
      toolCallId: message.toolCallId,
      toolName: message.toolName,
      isError: Boolean(message.isError),
      content: blocks(message.content),
    };
  }
  return { role: message.role, content: blocks(message.content) };
}

function segmentLabel(segment, scopedOrdinal) {
  return segment.kind === 'scoped-instruction' ? `scoped-instruction#${scopedOrdinal}` : segment.id;
}

function canonicalItems(snapshot) {
  const hashes = redactionHashes(snapshot);
  const items = [{ region: 'tools', label: 'tools', text: JSON.stringify(snapshot.tools) }];
  let scopedOrdinal = 0;
  for (const segment of snapshot.promptPlan.segments) {
    if (segment.kind === 'scoped-instruction') scopedOrdinal += 1;
    items.push({ region: 'instructions', label: segmentLabel(segment, scopedOrdinal), text: `${segment.content}\n\n` });
  }
  snapshot.messages.forEach((message, index) => {
    items.push({
      region: 'input',
      label: `${index}:${message.role}`,
      inputIndex: index,
      text: JSON.stringify(canonicalMessage(message, index, hashes)),
    });
  });
  return items.map((item) => ({ ...item, bytes: utf8Bytes(item.text) }));
}

function add(map, key, value) {
  map[key] = (map[key] ?? 0) + value;
}

function composition(snapshot) {
  const instructionsByKind = {};
  for (const segment of snapshot.promptPlan.segments) add(instructionsByKind, segment.kind, utf8Bytes(segment.content));
  const input = {
    userText: 0,
    userImages: 0,
    userImageBytes: 0,
    assistantText: 0,
    toolCallArguments: 0,
    reasoningItems: 0,
    toolResultText: 0,
    toolResultImages: 0,
    toolResultImageBytes: 0,
  };
  const toolResultBytesByTool = {};
  for (const message of snapshot.messages) {
    const content =
      typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : (message.content ?? []);
    for (const block of content) {
      if (block.type === 'text') {
        const bytes = utf8Bytes(block.text ?? '');
        if (message.role === 'user') input.userText += bytes;
        else if (message.role === 'assistant') input.assistantText += bytes;
        else {
          input.toolResultText += bytes;
          add(toolResultBytesByTool, message.toolName ?? 'unknown', bytes);
        }
      } else if (block.type === 'image') {
        const bytes = Number(block.byteLength ?? String(block.data ?? '').length);
        if (message.role === 'toolResult') {
          input.toolResultImages += 1;
          input.toolResultImageBytes += bytes;
        } else {
          input.userImages += 1;
          input.userImageBytes += bytes;
        }
      } else if (block.type === 'toolCall') input.toolCallArguments += utf8Bytes(JSON.stringify(block.arguments ?? {}));
      else if (block.type === 'thinking') input.reasoningItems += 1;
    }
  }
  return {
    instructionsBytes: utf8Bytes(
      snapshot.promptPlan.systemPrompt ?? snapshot.promptPlan.segments.map((segment) => segment.content).join('\n\n'),
    ),
    instructionsByKind,
    toolCount: snapshot.tools.length,
    toolBytes: utf8Bytes(JSON.stringify(snapshot.tools)),
    messageCount: snapshot.messages.length,
    input,
    toolResultBytesByTool,
  };
}

function commonPrefixBytes(left, right) {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left.charCodeAt(index) === right.charCodeAt(index)) index += 1;
  return utf8Bytes(left.slice(0, index));
}

/** Where `current` first departs from `previous` in canonical order. */
export function firstDifference(previousItems, currentItems) {
  const previousTotal = previousItems.reduce((sum, item) => sum + item.bytes, 0);
  const currentTotal = currentItems.reduce((sum, item) => sum + item.bytes, 0);
  let shared = 0;
  let index = 0;
  while (
    index < previousItems.length &&
    index < currentItems.length &&
    previousItems[index].region === currentItems[index].region &&
    previousItems[index].label === currentItems[index].label &&
    previousItems[index].text === currentItems[index].text
  ) {
    shared += previousItems[index].bytes;
    index += 1;
  }
  let diff;
  if (index === previousItems.length) diff = { region: 'none' };
  else {
    const before = previousItems[index];
    const after = currentItems[index];
    if (after && before.region === after.region && before.label === after.label)
      shared += commonPrefixBytes(before.text, after.text);
    const previousInputCount = previousItems.filter((item) => item.region === 'input').length;
    diff = {
      region: before.region,
      label: before.label,
      itemIndex: index,
      ...(before.region === 'input' ? { fromEnd: previousInputCount - before.inputIndex } : {}),
    };
  }
  return {
    ...diff,
    sharedBytes: shared,
    coveredOfPrevious: previousTotal ? shared / previousTotal : 1,
    sharedOfCurrent: currentTotal ? shared / currentTotal : 1,
  };
}

function scopeKind(snapshot) {
  const turn = String(snapshot.turnId ?? '');
  if (turn.startsWith('compaction-handoff')) return 'compaction';
  if (turn.startsWith('permission-review')) return 'permission-review';
  if (turn.startsWith('closing-review')) return 'closing-review';
  // The snapshot keeps the execution scope id (`src/shared/utils/executionScope.ts`); only its folder name is escaped.
  return String(snapshot.sessionId ?? '').includes('::subagent::') ? 'subagent' : 'root';
}

function diffClass(diff) {
  if (diff.region === 'none') return 'append-only';
  if (diff.region === 'input') return diff.fromEnd <= 1 ? 'input:previous-tail' : 'input:earlier-history';
  if (diff.region === 'instructions') return `instructions:${diff.label}`;
  return diff.region;
}

/** A cache entry outlives this gap between request starts only with a TTL longer than the default. */
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
/** The first upper-snake code in a tool result, as `src/shared/utils/errorCodeToken.ts` reads one. */
const ERROR_CODE = /\b([A-Z][A-Z0-9]*_[A-Z0-9_]{1,125})\b/u;

const resultText = (message) =>
  (typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : (message.content ?? []))
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');

/**
 * The tool calls one scope made across all its recorded requests, each once by call id (calls a compaction later
 * folded away still count): how many repeat an earlier call with the same name and arguments, and which failed.
 */
function scopeToolActivity(snapshots) {
  const calls = new Map();
  const results = new Map();
  for (const snapshot of snapshots) {
    for (const message of snapshot.messages) {
      if (message.role === 'assistant' && Array.isArray(message.content))
        for (const block of message.content)
          if (block.type === 'toolCall' && block.id && !calls.has(block.id))
            calls.set(block.id, {
              tool: block.name,
              key: `${block.name}\u0000${JSON.stringify(block.arguments ?? {})}`,
            });
      if (message.role === 'toolResult' && message.toolCallId && !results.has(message.toolCallId))
        results.set(message.toolCallId, message);
    }
  }
  const seen = new Set();
  const repeatedByTool = {};
  const failures = {};
  for (const [id, call] of calls) {
    if (seen.has(call.key)) add(repeatedByTool, call.tool, 1);
    seen.add(call.key);
    const result = results.get(id);
    if (result?.isError) add(failures, `${call.tool} ${ERROR_CODE.exec(resultText(result))?.[1] ?? 'UNCODED'}`, 1);
  }
  return { calls: calls.size, repeatedByTool, failures };
}

const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const ratio = (part, whole) => (whole ? part / whole : null);

/** Profile snapshots grouped by execution scope, in request order. */
export function profileRequests(snapshots) {
  const byScope = new Map();
  for (const snapshot of snapshots) {
    const key = String(snapshot.sessionId ?? 'unknown');
    byScope.set(key, [...(byScope.get(key) ?? []), snapshot]);
  }
  const requests = [];
  const activity = [];
  for (const [scope, list] of byScope) {
    list.sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.callIndex - right.callIndex);
    // Each kind is its own request chain: an interleaved review or compaction is not the root's previous request.
    const previousByKind = new Map();
    let compactionPending = false;
    const startedByKind = new Map();
    for (const snapshot of list) {
      const items = canonicalItems(snapshot);
      const usage = snapshot.usage ?? {};
      const kind = scopeKind(snapshot);
      const previous = previousByKind.get(kind);
      const mainChain = kind === 'root' || kind === 'subagent';
      const afterCompaction = mainChain && compactionPending;
      if (mainChain) compactionPending = false;
      if (kind === 'compaction') compactionPending = true;
      const started = Date.parse(snapshot.createdAt);
      const finished = Date.parse(snapshot.completedAt ?? '');
      const previousStart = startedByKind.get(kind);
      startedByKind.set(kind, started);
      requests.push({
        scope,
        kind,
        turn: snapshot.turnId ?? null,
        callIndex: snapshot.callIndex,
        createdAt: snapshot.createdAt,
        completedAt: snapshot.completedAt ?? null,
        durationMs: Number.isFinite(started) && Number.isFinite(finished) ? finished - started : null,
        gapMs: Number.isFinite(started) && Number.isFinite(previousStart) ? started - previousStart : null,
        afterCompaction,
        model: snapshot.route?.modelId ?? null,
        cacheEnabled: Boolean(snapshot.cache?.enabled),
        inputTokens: usage.inputTokens ?? null,
        cacheReadTokens: usage.cacheReadTokens ?? null,
        outputTokens: usage.outputTokens ?? null,
        canonicalBytes: items.reduce((sum, item) => sum + item.bytes, 0),
        estimatedTokens: items.reduce((sum, item) => sum + estimateTokens(item.text), 0),
        toolsHash: sha(items[0].text),
        composition: composition(snapshot),
        difference: previous ? firstDifference(previous.items, items) : null,
      });
      previousByKind.set(kind, { items });
    }
    const mainChain = list.filter((snapshot) => ['root', 'subagent'].includes(scopeKind(snapshot)));
    if (mainChain.length) activity.push({ kind: scopeKind(mainChain[0]), ...scopeToolActivity(mainChain) });
  }
  return { requests, summary: summarize(requests, activity) };
}

function summarizeGroup(rows) {
  const inputUsage = rows.flatMap((row) => (row.inputTokens === null ? [] : [row.inputTokens]));
  const cacheUsage = rows.flatMap((row) => (row.cacheReadTokens === null ? [] : [row.cacheReadTokens]));
  const paired = rows.filter((row) => row.inputTokens !== null && row.cacheReadTokens !== null);
  const inputTokens = inputUsage.length > 0 ? inputUsage.reduce((sum, tokens) => sum + tokens, 0) : null;
  const cacheReadTokens = cacheUsage.length > 0 ? cacheUsage.reduce((sum, tokens) => sum + tokens, 0) : null;
  const cacheReadRatio = ratio(
    paired.reduce((sum, row) => sum + row.cacheReadTokens, 0),
    paired.reduce((sum, row) => sum + row.inputTokens, 0),
  );
  const compared = rows.filter((row) => row.difference);
  const differences = {};
  for (const row of compared) add(differences, diffClass(row.difference), 1);
  const toolChanges = compared.filter((row) => row.difference.region === 'tools').length;
  const stableButUncachedRows = compared.filter(
    (row) =>
      row.difference.coveredOfPrevious >= 0.9 &&
      row.inputTokens &&
      row.cacheReadTokens !== null &&
      ratio(row.cacheReadTokens, row.inputTokens) < 0.5,
  );
  const stableButUncached = stableButUncachedRows.length;
  const expired = stableButUncachedRows.filter((row) => row.gapMs !== null && row.gapMs >= DEFAULT_CACHE_TTL_MS);
  const share = {
    instructions: 0,
    tools: 0,
    userText: 0,
    assistantText: 0,
    toolCallArguments: 0,
    toolResultText: 0,
    images: 0,
  };
  const toolResultBytesByTool = {};
  for (const row of rows) {
    const { input } = row.composition;
    share.instructions += row.composition.instructionsBytes;
    share.tools += row.composition.toolBytes;
    share.userText += input.userText;
    share.assistantText += input.assistantText;
    share.toolCallArguments += input.toolCallArguments;
    share.toolResultText += input.toolResultText;
    share.images += input.userImageBytes + input.toolResultImageBytes;
    for (const [tool, bytes] of Object.entries(row.composition.toolResultBytesByTool))
      add(toolResultBytesByTool, tool, bytes);
  }
  const shareTotal = Object.values(share).reduce((sum, value) => sum + value, 0);
  // Input the cache did not cover on the request right after a tool-list change or a compaction.
  const uncached = (selected) => {
    const measured = selected.filter((row) => row.inputTokens !== null && row.cacheReadTokens !== null);
    return {
      requests: selected.length,
      tokens: measured.reduce((sum, row) => sum + Math.max(0, row.inputTokens - row.cacheReadTokens), 0),
    };
  };
  const durations = rows.flatMap((row) => (row.durationMs === null ? [] : [row.durationMs]));
  const starts = rows.map((row) => Date.parse(row.createdAt)).filter(Number.isFinite);
  const ends = rows.map((row) => Date.parse(row.completedAt ?? row.createdAt)).filter(Number.isFinite);
  return {
    requests: rows.length,
    scopes: new Set(rows.map((row) => row.scope)).size,
    inputTokens,
    cacheReadTokens,
    cacheReadRatio,
    averageInputTokens: inputTokens === null ? null : Math.round(inputTokens / inputUsage.length),
    cacheEnabledRequests: rows.filter((row) => row.cacheEnabled).length,
    firstDifference: differences,
    toolChanges,
    uncachedAfterToolChange: uncached(compared.filter((row) => row.difference.region === 'tools')),
    uncachedAfterCompaction: uncached(rows.filter((row) => row.afterCompaction)),
    busyMs: durations.length ? durations.reduce((sum, value) => sum + value, 0) : null,
    medianCoveredOfPrevious: median(compared.map((row) => row.difference.coveredOfPrevious)),
    stablePrefixButUncached: stableButUncached,
    stablePrefixButUncachedAfterFiveMinutes: expired.length,
    byteShare: Object.fromEntries(Object.entries(share).map(([key, value]) => [key, ratio(value, shareTotal)])),
    topToolResultBytes: Object.entries(toolResultBytesByTool)
      .sort((left, right) => right[1] - left[1])
      .slice(0, 8)
      .map(([tool, bytes]) => ({ tool, share: ratio(bytes, share.toolResultText) })),
    maxImagesInRequest: Math.max(
      0,
      ...rows.map((row) => row.composition.input.userImages + row.composition.input.toolResultImages),
    ),
    wallClockMs: starts.length ? Math.max(...ends) - Math.min(...starts) : null,
  };
}

const top = (counts, limit) =>
  Object.entries(counts)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }));

/** Tool calls, repeats and failures summed over the scopes of one kind (or all of them). */
function summarizeActivity(scopes) {
  const repeatedByTool = {};
  const failures = {};
  for (const scope of scopes) {
    for (const [tool, count] of Object.entries(scope.repeatedByTool)) add(repeatedByTool, tool, count);
    for (const [entry, count] of Object.entries(scope.failures)) add(failures, entry, count);
  }
  const sum = (counts) => Object.values(counts).reduce((total, count) => total + count, 0);
  return {
    calls: scopes.reduce((total, scope) => total + scope.calls, 0),
    repeatedCalls: sum(repeatedByTool),
    topRepeated: top(repeatedByTool, 8),
    failedCalls: sum(failures),
    topFailures: top(failures, 8),
  };
}

function summarize(requests, activity = []) {
  const kinds = {};
  for (const kind of new Set(requests.map((row) => row.kind)))
    kinds[kind] = {
      ...summarizeGroup(requests.filter((row) => row.kind === kind)),
      toolActivity: summarizeActivity(activity.filter((scope) => scope.kind === kind)),
    };
  return { all: { ...summarizeGroup(requests), toolActivity: summarizeActivity(activity) }, byKind: kinds };
}

const percent = (value) => (value === null || value === undefined ? 'n/a' : `${(value * 100).toFixed(1)}%`);

export function renderMarkdown(summary) {
  const lines = [
    '| 范围 | 请求 | 输入 token | 缓存读取 | 比例 | 平均输入 | tools 变化 | 相邻请求覆盖前一请求的中位比例 | 前缀稳定但未命中 |',
    '|---|---|---|---|---|---|---|---|---|',
  ];
  for (const [kind, group] of [['all', summary.all], ...Object.entries(summary.byKind)]) {
    lines.push(
      `| ${kind} | ${group.requests} | ${group.inputTokens ?? 'n/a'} | ${group.cacheReadTokens ?? 'n/a'} | ${percent(group.cacheReadRatio)} | ${group.averageInputTokens ?? 'n/a'} | ${group.toolChanges} | ${percent(group.medianCoveredOfPrevious)} | ${group.stablePrefixButUncached} |`,
    );
  }
  const all = summary.all;
  lines.push(
    '',
    `首个差异位置：${
      Object.entries(all.firstDifference)
        .map(([key, count]) => `${key} ${count}`)
        .join('，') || '无'
    }`,
  );
  lines.push(
    `字节占比：${Object.entries(all.byteShare)
      .map(([key, value]) => `${key} ${percent(value)}`)
      .join('，')}`,
  );
  lines.push(
    `工具返回字节占比前列：${all.topToolResultBytes.map((entry) => `${entry.tool} ${percent(entry.share)}`).join('，') || '无'}`,
  );
  lines.push(
    `单次请求最多图片：${all.maxImagesInRequest}；首末请求跨度：${all.wallClockMs === null ? 'n/a' : `${Math.round(all.wallClockMs / 1000)}s`}`,
  );
  lines.push(
    `前缀稳定但未命中：${all.stablePrefixButUncached} 次，其中距上一次请求 5 分钟以上（缓存过期）${all.stablePrefixButUncachedAfterFiveMinutes} 次`,
  );
  const activity = all.toolActivity;
  const listed = (entries) => entries.map((entry) => `${entry.name} ${entry.count}`).join('，') || '无';
  lines.push(
    `工具调用：${activity.calls} 次；参数完全相同的重复调用 ${activity.repeatedCalls} 次（${listed(activity.topRepeated)}）；` +
      `失败 ${activity.failedCalls} 次（${listed(activity.topFailures)}）`,
  );
  const compaction = summary.byKind.compaction;
  lines.push(
    `工具列表变化后的请求：${all.uncachedAfterToolChange.requests} 次，未命中缓存的输入 ${all.uncachedAfterToolChange.tokens} token；` +
      `压缩后的请求：${all.uncachedAfterCompaction.requests} 次，未命中缓存的输入 ${all.uncachedAfterCompaction.tokens} token；` +
      `压缩：${compaction?.requests ?? 0} 次，耗时 ${compaction?.busyMs == null ? 'n/a' : `${Math.round(compaction.busyMs / 1000)}s`}`,
  );
  return lines.join('\n');
}

function main(argv) {
  const roots = [];
  let jsonOut;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--json') jsonOut = argv[++index];
    else roots.push(argv[index]);
  }
  if (!roots.length || (argv.includes('--json') && !jsonOut)) {
    console.error('Usage: node scripts/request-cache-profile.mjs <llm-calls dir>... [--json <file>]');
    process.exit(2);
  }
  const { snapshots, ignoredFiles } = loadSnapshots(roots);
  if (!snapshots.length) throw new Error('No request snapshots found under the given directories.');
  const profile = profileRequests(snapshots);
  if (jsonOut) fs.writeFileSync(jsonOut, `${JSON.stringify({ ignoredFiles, ...profile }, null, 2)}\n`, 'utf8');
  console.log(renderMarkdown(profile.summary));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
