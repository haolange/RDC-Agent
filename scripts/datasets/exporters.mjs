/**
 * The three export shapes. Each builds the unredacted sample of one session, says what it is compared by for
 * deduplication, and renders redacted samples into files.
 */
import { appSource } from '../lib/appSource.mjs';
import { Rejection } from './reject.mjs';
import { finalClaimsOf } from './sample.mjs';
import { taskOf } from './outcome.mjs';
import { textOf } from './trace.mjs';

const { serializePackage } = appSource('main/knowledge/knowledgePackage');
const { ingestKnowledge } = appSource('main/knowledge/knowledgeIngest');

const toolNameOf = (call) => (call.arguments?.operation ? `${call.tool}:${call.arguments.operation}` : call.tool);

/** Task, tools used in order, and final claims (the final answer when there is none). */
function contentKey({ record, trace }) {
  const claims = finalClaimsOf(trace).map(({ claim }) => claim.statement);
  return [
    taskOf(record.visibleTurns),
    ...trace.calls.map(toolNameOf),
    ...(claims.length ? claims.sort() : [trace.finalAnswer]),
  ].join('\n');
}

/** A session's answer as a card a person can review. It carries no review state above `draft`. */
function knowledgeSample({ record, trace, labels }) {
  const claims = finalClaimsOf(trace);
  if (!claims.length) throw new Rejection('no-claims', 'no final claim to propose as knowledge');
  const task = taskOf(record.visibleTurns);
  const title = trace.report?.title ?? task.split('\n')[0].slice(0, 120);
  const known = (value) => (value === 'unknown' ? undefined : value);
  return {
    type: 'case',
    title,
    scope: {
      api: known(labels.graphicsApi),
      gpuVendor: known(labels.gpuVendor),
      gpuArch: known(labels.gpuArchitecture),
    },
    body: [
      `# ${title}`,
      '## Task',
      task,
      '## Conclusions',
      ...claims.map(({ claim }) => `- [${claim.claimKind}, ${claim.verification}] ${claim.statement}`),
      '## Evidence',
      ...claims.flatMap(({ evidence }) => evidence.filter((item) => !item.missing).map((item) => `- ${item.summary}`)),
    ].join('\n\n'),
  };
}

function knowledgeFiles(samples) {
  const cards = samples.map(({ id, value }) => ({
    cardId: `staging:cases/dataset-${id}.md`,
    relativePath: `cases/dataset-${id}.md`,
    lifecycle: 'draft',
    relations: [],
    ...value,
    scope: Object.fromEntries(Object.entries(value.scope).filter(([, entry]) => entry !== undefined)),
  }));
  const text = serializePackage(cards, new Date().toISOString());
  // The reviewing application must accept the whole file, every card as a draft.
  const imported = ingestKnowledge(text, { spaceId: 'staging' });
  const refused = imported.items.filter((item) => item.status !== 'draft');
  if (refused.length || imported.items.length !== cards.length)
    throw new Error(`The knowledge importer refused the package: ${refused.map((item) => item.reason).join(', ')}`);
  return [{ name: 'candidates.yaml', text }];
}

/** Every tool the session called, the ones made inside tool_script included. */
const allowedToolsOf = (trace) => [...new Set(trace.calls.map((call) => call.tool))].sort();

function benchmarkSample({ trace, truth, outcome }) {
  if (!truth) throw new Rejection('no-scorable-ground-truth', 'no supplied case and no verified fault event');
  const { captures } = trace.environment;
  // A supplied case names its capture; a derived one is only unambiguous when the session read a single capture.
  const capture =
    truth.source === 'supplied-case'
      ? captures.find((entry) => truth.capture.includes(entry.sha256))
      : captures.length === 1 && captures[0];
  if (!capture) throw new Rejection('no-capture-identity', 'no single recorded capture answers this task');
  // A supplied case is its author's text and patterns; only what comes from the session is redacted.
  return {
    capture: { fileName: capture.fileName, sha256: capture.sha256 },
    allowedTools: allowedToolsOf(trace),
    ...(truth.source === 'supplied-case'
      ? { supplied: truth }
      : { prompt: truth.prompt, tasks: truth.tasks, requiredToolCalls: requiredCallsOf(trace) }),
    groundTruth: truth.groundTruth,
    truthSource: truth.source,
    sessionOutcome: outcome.outcome,
  };
}

/** The successful GPU operations behind the final claims' evidence, as the eval requires them of an answer. */
function requiredCallsOf(trace) {
  const operations = finalClaimsOf(trace)
    .flatMap(({ evidence }) => evidence)
    .flatMap((item) => item.artifacts ?? [])
    .map((artifact) => artifact.call)
    .filter((call) => call?.gpu && !call.isError)
    .map((call) => call.gpu.operation);
  return [...new Set(operations)].map((operation) => ({ name: 'gpu', args: { operation } }));
}

function benchmarkFiles(samples) {
  return samples.map(({ id, value, labels }) => {
    const { capture, supplied, ...rest } = value;
    const scored = supplied
      ? { prompt: supplied.prompt, tasks: supplied.tasks, requiredToolCalls: supplied.requiredToolCalls ?? [] }
      : {};
    const entry = {
      id: `dataset-${id}`,
      ...rest,
      ...scored,
      capture: `${capture.fileName} (sha256 ${capture.sha256})`,
      labels,
    };
    return { name: `dataset-${id}.json`, text: `${JSON.stringify(entry, null, 2)}\n` };
  });
}

/** The conversation as the model saw it: no system prompt, no reasoning, no calls a tool made inside itself. */
function conversationOf(turns) {
  const messages = [];
  const open = new Set();
  for (const message of turns.flatMap((turn) => turn.messages)) {
    const content = textOf(message.content);
    const images = Array.isArray(message.content) && message.content.some((block) => block.type === 'image');
    if (images) throw new Rejection('binary-content', 'a message holds an image the export cannot carry');
    if (message.role === 'user') messages.push({ role: 'user', content });
    else if (message.role === 'assistant') {
      const calls = message.content.filter((block) => block.type === 'toolCall');
      calls.forEach((call) => open.add(call.id));
      messages.push({
        role: 'assistant',
        content,
        ...(calls.length
          ? { toolCalls: calls.map(({ id, name, arguments: args }) => ({ id, name, arguments: args })) }
          : {}),
      });
    } else if (message.role === 'toolResult') {
      if (!open.delete(message.toolCallId)) throw new Rejection('unpaired-tool-call', message.toolCallId);
      const { toolCallId, toolName: name, isError } = message;
      messages.push({ role: 'tool', toolCallId, name, content, isError });
    }
  }
  if (open.size) throw new Rejection('unpaired-tool-call', [...open].join(', '));
  return messages;
}

/** Tool definitions live in the request snapshots, not in the session record. */
function toolsOf(record, snapshots) {
  const turnIds = new Set(record.visibleTurns.map((turn) => turn.turnId));
  const tools = new Map();
  for (const snapshot of snapshots)
    if (snapshot.sessionId === record.session.sessionId && turnIds.has(snapshot.turnId))
      for (const tool of snapshot.tools ?? []) tools.set(tool.name, tool);
  return tools;
}

function trainingSample({ record, snapshots }) {
  const messages = conversationOf(record.visibleTurns.filter((turn) => turn.status === 'complete'));
  const tools = toolsOf(record, snapshots);
  const called = messages.flatMap((message) => message.toolCalls ?? []);
  if (called.some((call) => !tools.has(call.name)))
    throw new Rejection('no-tool-definitions', 'the request snapshots do not define every tool the session called');
  return { tools: [...tools.values()].sort((left, right) => left.name.localeCompare(right.name)), messages };
}

const trainingFiles = (samples) => [
  {
    name: 'conversations.jsonl',
    text: samples
      .map(({ id, value, labels, providers }) => `${JSON.stringify({ id, providers, labels, ...value })}\n`)
      .join(''),
  },
];

export const EXPORTERS = {
  knowledge: { needsVerified: true, sample: knowledgeSample, contentKey, files: knowledgeFiles },
  benchmark: {
    needsVerified: false,
    sample: benchmarkSample,
    // Attempts at one task are one benchmark case however differently they went.
    contentKey: ({ record, trace, truth }) =>
      [taskOf(record.visibleTurns), trace.environment.captures[0]?.sha256, ...truth.tasks.map((t) => t.expected)].join(
        '\n',
      ),
    files: benchmarkFiles,
  },
  training: { needsVerified: true, sample: trainingSample, contentKey, files: trainingFiles },
};
