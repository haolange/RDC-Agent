/**
 * Grades a finished session against an eval suite (scripts/evals/*.json): its answers, the tool calls the suite
 * requires and the evidence its reports cite. Used by eval-investigation.mjs and eval-live.mjs.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nestedExchangesOf } from './nestedCalls.mjs';

const suiteDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'evals');

export const readSuite = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

export const allSuites = () =>
  fs
    .readdirSync(suiteDirectory)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => readSuite(path.join(suiteDirectory, name)));

export function suiteNamed(id) {
  const file = path.join(suiteDirectory, `${id}.json`);
  if (!fs.existsSync(file)) throw new Error(`no eval suite ${id} in ${suiteDirectory}`);
  return readSuite(file);
}

/** Emphasis and code marks, but not a lone asterisk: `500*500` is an answer. */
const withoutEmphasis = (line) => line.replace(/`/g, '').replace(/(?<!\w)(\*{1,2})(?=\S)(.+?)(?<=\S)\1(?!\w)/g, '$2');

/** `Q<n>: answer` lines, also as list items; the last one per question wins, so a model may draft and then settle. */
function answerLines(text) {
  const answers = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = withoutEmphasis(line).match(/^\s*(?:[-*+]\s+|\d+[.)]\s+)?(Q\d+)\s*[:：]\s*(.+)$/i);
    if (match) answers.set(match[1].toUpperCase(), match[2].trim());
  }
  return answers;
}

/** Rebuild the message fields used by the evaluator from the append-only conversation journal. */
export function latestCompletedAssistant(records) {
  const messages = new Map();
  for (const record of records) {
    if (record.op === 'delta') {
      const previous = messages.get(record.id);
      if (!previous) throw new Error(`conversation delta has no preceding message: ${record.id}`);
      messages.set(record.id, { ...previous, ...record.patch, id: previous.id, updatedAt: record.updatedAt });
      continue;
    }
    const previous = messages.get(record.id);
    if (!previous || (record.updatedAt ?? record.createdAt) >= (previous.updatedAt ?? previous.createdAt)) {
      messages.set(record.id, record);
    }
  }
  return [...messages.values()]
    .sort((left, right) => left.createdAt - right.createdAt)
    .filter((message) => message.role === 'assistant' && message.status === 'complete')
    .at(-1);
}

export const accepts = (task, answer) => task.accept.some((pattern) => new RegExp(pattern, 'iu').test(answer));

export function gradeAnswers(text, tasks) {
  const answers = answerLines(text);
  const results = tasks.map((task) => {
    const answer = answers.get(task.id) ?? '';
    const passed = Boolean(answer) && accepts(task, answer);
    return { id: task.id, name: task.name, expected: task.expected, answer: answer || '(no answer line)', passed };
  });
  return { score: results.filter((result) => result.passed).length / results.length, results };
}

/**
 * Evidence grading (S-EVIDENCE-01): every observed claim a report concludes from must cite Evidence the session
 * actually recorded. `records` are the investigation record bodies found under the session directory.
 */
export function gradeEvidence(records, refResolves = () => true) {
  const evidence = new Set();
  const claims = new Map();
  const reports = [];
  const danglingRefs = [];
  for (const record of records) {
    for (const item of [record, ...(Array.isArray(record.items) ? record.items : [])]) {
      if (typeof item.evidenceId === 'string') {
        evidence.add(item.evidenceId);
        for (const ref of item.artifactRefs ?? [])
          if (!refResolves(ref.uri, ref.expectedHash)) danglingRefs.push(`${item.evidenceId} -> ${ref.uri}`);
      }
      if (typeof item.claimId === 'string') claims.set(item.claimId, item);
    }
    if (record.reportContract) reports.push(record);
  }
  const uncited = [];
  for (const report of reports) {
    for (const claimId of report.claimIds ?? []) {
      const claim = claims.get(claimId);
      if (!claim) continue;
      if (claim.projectionKind == null && (!claim.compactProvenance || claim.compactProvenance.length === 0)) {
        if (claim.epistemic === 'observed' && !(claim.evidenceIds ?? []).some((id) => evidence.has(id))) {
          uncited.push(claim.claimId);
        }
        continue;
      }
      for (const entry of claim.compactProvenance ?? []) {
        const source = claims.get(entry.sourceClaimId);
        if (source?.epistemic !== 'observed') continue;
        if (!(source.evidenceIds ?? []).some((id) => evidence.has(id))) uncited.push(source.claimId);
      }
    }
  }
  return { reports: reports.length, uncited: [...new Set(uncited)], danglingRefs };
}

/** `arguments` contains `expected`: every listed key matches, recursively; arrays and scalars compare whole. */
function containsArgs(actual, expected) {
  if (expected === null || typeof expected !== 'object' || Array.isArray(expected))
    return JSON.stringify(actual) === JSON.stringify(expected);
  return (
    actual !== null &&
    typeof actual === 'object' &&
    Object.entries(expected).every(([key, value]) => containsArgs(actual[key], value))
  );
}

/**
 * Tool-call grading: each required call (tool name plus the arguments it must contain) was made in a committed turn,
 * by the model or by a script it ran, and its result was not an error. `entries` are the session-context.jsonl turn
 * entries.
 */
export function gradeToolCalls(entries, required = []) {
  const messages = entries.flatMap((entry) => entry.messages ?? []);
  const results = new Map(
    messages.filter((message) => message.role === 'toolResult').map((message) => [message.toolCallId, message]),
  );
  const direct = messages
    .filter((message) => message.role === 'assistant' && Array.isArray(message.content))
    .flatMap((message) => message.content.filter((block) => block.type === 'toolCall'))
    .map((call) => ({ call, result: results.get(call.id) }));
  const nested = nestedExchangesOf(messages);
  const missing = required.filter(
    (expected) =>
      ![...direct, ...nested].some(
        ({ call, result }) =>
          call.name === expected.name &&
          containsArgs(call.arguments, expected.args ?? {}) &&
          result !== undefined &&
          !result.isError,
      ),
  );
  return {
    calls: direct.length,
    nestedCalls: nested.length,
    missing: missing.map((expected) => `${expected.name} ${JSON.stringify(expected.args ?? {})}`),
  };
}

/** session://<area>/<path> is stored at <session>/session-artifacts/<area>/<path>; the hash is the bytes' SHA-256. */
function sessionRefResolver(directory) {
  return (uri, expectedHash) => {
    const match = /^session:\/\/([^/]+)\/(.+)$/.exec(uri ?? '');
    if (!match || match[2].split('/').includes('..')) return false;
    const file = path.join(directory, 'session-artifacts', match[1], match[2]);
    if (!fs.existsSync(file)) return false;
    const hash = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    return String(expectedHash ?? '').replace(/^sha256:/, '') === hash;
  };
}

export function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function readSessionRecords(directory) {
  const records = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.json')) {
        try {
          const record = JSON.parse(fs.readFileSync(full, 'utf8'));
          if (record && typeof record === 'object' && !Array.isArray(record)) records.push(record);
        } catch {
          /* not a JSON record */
        }
      }
    }
  };
  walk(directory);
  return records;
}

function finalAnswer(directory) {
  const history = path.join(directory, 'conversation.jsonl');
  if (!fs.existsSync(history)) throw new Error(`no conversation.jsonl in ${directory}`);
  const message = latestCompletedAssistant(readJsonl(history));
  if (!message) throw new Error(`no completed assistant message in ${history}`);
  return message.content;
}

export function gradeSession(directory, suite, minScore = 1) {
  const records = readSessionRecords(directory);
  const reports = records.filter((record) => record.recordType === 'InvestigationReport' || record.reportContract);
  const answers = gradeAnswers(
    [finalAnswer(directory), ...reports.map((record) => JSON.stringify(record))].join('\n'),
    suite.tasks,
  );
  const tools = gradeToolCalls(readJsonl(path.join(directory, 'session-context.jsonl')), suite.requiredToolCalls);
  const evidence = gradeEvidence(records, sessionRefResolver(directory));
  return {
    answers,
    tools,
    evidence,
    passed:
      answers.score >= minScore &&
      tools.missing.length === 0 &&
      evidence.uncited.length === 0 &&
      evidence.danglingRefs.length === 0 &&
      (!suite.requiresReport || evidence.reports > 0),
  };
}

const listed = (items) => (items.length ? ` (${items.join(', ')})` : '');

export function printGrade(suite, { answers, tools, evidence }) {
  for (const item of answers.results)
    console.log(
      `${item.passed ? 'PASS' : 'FAIL'}  ${item.id} ${item.name}: ${item.answer}${item.passed ? '' : `  (expected ${item.expected})`}`,
    );
  const passed = answers.results.filter((item) => item.passed).length;
  const label = `[eval:${suite.id}]`;
  console.log(`${label} score ${(answers.score * 100).toFixed(0)}% (${passed}/${answers.results.length})`);
  console.log(
    `${label} tool calls: ${tools.calls} by the model, ${tools.nestedCalls} by its scripts, ${tools.missing.length} required call(s) missing or failed${listed(tools.missing)}`,
  );
  console.log(
    `${label} evidence: ${evidence.reports} report(s), ${evidence.uncited.length} observed source claim(s) without recorded evidence${listed(evidence.uncited)}, ${evidence.danglingRefs.length} unresolved evidence ref(s)${listed(evidence.danglingRefs)}`,
  );
}
