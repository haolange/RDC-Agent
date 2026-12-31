#!/usr/bin/env node
// Answers eval suites (scripts/evals/*.json) with a real model in a disposable instance of the app and grades them.
//   node scripts/eval-live.mjs --gpu-tool <installation> --fixtures <GPU Tool tests/fixtures> \
//     --provider <provider id> --model <model id> --api-key-env <NAME> --out <directory> --max-input-tokens <n> \
//     [--suites a,b] [--without tool_script] [--lang en] [--reasoning low] [--minutes 15]
// Every suite that names its captures (`inputs`) becomes one General session: the captures are copied into a new project
// under the neutral names the suite gives them, the first one is opened on the local device and the suite's prompt is
// sent. Permissions stay at their default: the runner approves `gpu` calls that only work on the replay and declines
// every other request. --without removes a tool from General, which makes a second run comparable with a first. The run
// stops before the next suite once --max-input-tokens is spent, and a turn that crosses it is cancelled.
// <out>/<suite>/ keeps the session as the app wrote it; <out>/results.json has the scores and measured token use.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { connectBridge, startDisposableInstance } from './lib/disposableInstance.mjs';
import { allSuites, gradeSession, printGrade, readJsonl } from './lib/evalGrading.mjs';
import { nestedExchangesOf } from './lib/nestedCalls.mjs';

const POLL_MS = 500;
const { values: options } = parseArgs({
  options: {
    'gpu-tool': { type: 'string' },
    fixtures: { type: 'string' },
    provider: { type: 'string' },
    model: { type: 'string' },
    'api-key-env': { type: 'string' },
    out: { type: 'string' },
    'max-input-tokens': { type: 'string' },
    suites: { type: 'string' },
    without: { type: 'string' },
    lang: { type: 'string', default: 'zh-CN' },
    reasoning: { type: 'string', default: 'low' },
    minutes: { type: 'string', default: '15' },
  },
});
for (const name of ['gpu-tool', 'fixtures', 'provider', 'model', 'api-key-env', 'out', 'max-input-tokens'])
  if (!options[name]) throw new Error(`--${name} is required`);
const apiKey = process.env[options['api-key-env']];
if (!apiKey) throw new Error(`the environment variable ${options['api-key-env']} is empty`);
const tokenCap = Number(options['max-input-tokens']);
const turnLimitMs = Number(options.minutes) * 60_000;
if (!(tokenCap > 0) || !(turnLimitMs > 0)) throw new Error('--max-input-tokens and --minutes are positive numbers');

const wanted = options.suites?.split(',');
const suites = allSuites().filter((suite) => suite.inputs && (!wanted || wanted.includes(suite.id)));
if (suites.length === 0 || (wanted && suites.length !== wanted.length))
  throw new Error(`no live suite named ${options.suites}`);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function configure(invoke) {
  const { settings: gpuCli } = await invoke('tool:verifyInstallation', {
    root: path.resolve(options['gpu-tool']),
    noProgressTimeoutMs: 300_000,
    env: {},
  });
  const connected = await invoke('llm:connectProvider', { providerId: options.provider, apiKey });
  if (!connected.success) throw new Error(`cannot connect ${options.provider}: ${connected.error}`);
  await invoke('settings:patch', [
    { op: 'tooling', value: { gpuCli } },
    { op: 'agentModels.setDefault', field: 'model', value: `${options.provider}:${options.model}` },
  ]);
  if (options.without) await removeFromGeneral(invoke, options.without);
}

async function removeFromGeneral(invoke, tool) {
  const { agents } = await invoke('settings:get');
  const general = agents.definitions.find((definition) => definition.id === 'general');
  if (!general.tools.includes(tool)) throw new Error(`General has no tool ${tool}; it has ${general.tools.join(', ')}`);
  const saved = await invoke('settings:saveAgentDefinition', {
    draft: { ...general, tools: general.tools.filter((item) => item !== tool) },
    clientRevision: 1,
    scope: 'user',
  });
  if (saved.status !== 'committed') throw new Error(`General was not saved: ${saved.error ?? saved.status}`);
}

/** Copies the suite's captures into a new project, opens the first and returns the session scope. */
async function openSession(invoke, suite, projectRoot) {
  fs.mkdirSync(projectRoot, { recursive: true });
  for (const { fixture, name } of suite.inputs)
    fs.copyFileSync(path.join(options.fixtures, fixture), path.join(projectRoot, name));
  const { project } = await invoke('project:add', projectRoot);
  const { projectId } = project;
  const { inputs } = await invoke(
    'project:inputs:importPaths',
    projectId,
    suite.inputs.map(({ name }) => path.join(projectRoot, name)),
  );
  const { session } = await invoke('session:create', projectId, suite.id);
  const scope = { projectId, sessionId: session.record.sessionId };
  const first = inputs.find((input) => input.fileName === suite.inputs[0].name);
  const { generation } = await invoke('capture:getReplayState', scope);
  await invoke('capture:openProjectInput', {
    ...scope,
    inputId: first.inputId,
    filePath: first.filePath,
    replayDeviceId: 'local',
    bindingGeneration: generation,
  });
  return { ...scope, sessionPath: session.record.sessionPath };
}

/** Every tool call shown in a reply's work trace that waits for an approval, calls made by scripts included. */
function pendingCalls(node) {
  if (node === null || typeof node !== 'object') return [];
  if (node.approval?.status === 'pending' && node.toolName) return [node];
  return Object.values(node).flatMap(pendingCalls);
}

/** Replay work is what the suites are about; starting a program, a protected path or an overwrite is `high`. */
const mayRun = (call) => call.toolName === 'gpu' && call.approval.risk !== 'high';

/** Sends the prompt and waits for the turn to end; `spare` input tokens are left for it. */
async function runTurn(invoke, { projectId, sessionId }, prompt, spare) {
  const requestId = `eval-${Date.now()}`;
  const accepted = await invoke('conversation:sendMessage', {
    requestId,
    projectId,
    sessionId,
    agentId: 'general',
    replayDeviceId: 'local',
    message: prompt,
    turnControls: { reasoningLevel: options.reasoning, maxContextMode: false, fastModel: false },
  });
  if (accepted.status !== 'accepted') throw new Error(`the message was not accepted: ${JSON.stringify(accepted)}`);
  const { turnId } = accepted.turn.userMessage;
  const deadline = Date.now() + turnLimitMs;
  const answered = new Set();
  let declined = 0;
  let stopped = null;
  for (;;) {
    await sleep(POLL_MS);
    const { messages } = await invoke('conversation:getHistory', sessionId);
    const reply = messages.findLast((message) => message.role === 'assistant' && message.turnId === turnId);
    if (reply && reply.status !== 'streaming') return { status: reply.status, declined, stopped };
    for (const call of pendingCalls(reply?.workTrace)) {
      const { approvalId } = call.approval;
      if (answered.has(approvalId)) continue;
      answered.add(approvalId);
      const approved = mayRun(call);
      if (!approved) declined += 1;
      await invoke('conversation:answerToolApproval', { sessionId, turnId, approvalId, approved });
    }
    if (stopped) continue;
    const { usage } = await invoke('workflow:getRunUsage', { sessionId });
    // The next request may be out already and cannot be taken back, so the one after it has to fit as well.
    if (usage && usage.inputTokens + 2 * usage.occupiedTokens > spare) stopped = 'token cap';
    else if (Date.now() > deadline) stopped = 'time limit';
    if (stopped) await invoke('conversation:cancelActiveTurn', { requestId, sessionId });
  }
}

/** What the session's committed model messages report. */
function measure(sessionPath) {
  const entries = readJsonl(path.join(sessionPath, 'session-context.jsonl'));
  const messages = entries.flatMap((entry) => entry.messages ?? []);
  const replies = messages.filter((message) => message.role === 'assistant');
  const sum = (key) => replies.reduce((total, message) => total + (message.usage?.[key] ?? 0), 0);
  return {
    requests: replies.length,
    inputTokens: sum('inputTokens'),
    cachedInputTokens: sum('cacheHitTokens'),
    outputTokens: sum('outputTokens'),
    toolCalls: replies.flatMap((message) => message.content.filter((block) => block.type === 'toolCall')).length,
    scriptCalls: nestedExchangesOf(messages).length,
    seconds: Math.round(entries.reduce((total, entry) => total + (entry.completedAt - entry.createdAt), 0) / 1000),
  };
}

const outRoot = path.resolve(options.out);
fs.mkdirSync(outRoot, { recursive: true });
const results = [];
const log = fs.createWriteStream(path.join(outRoot, 'app.log'));
const instance = await startDisposableInstance({
  env: { GPU_AGENT_BROWSER_QA_FULL_ACCESS: '1' },
  onLine: (line) => log.write(`${line.replace(/qaBootstrap=\S+/u, 'qaBootstrap=…')}\n`),
});
try {
  const invoke = await connectBridge(instance.qaUrl);
  await configure(invoke);
  let spent = 0;
  for (const suite of suites) {
    if (spent >= tokenCap) {
      console.log(`[eval:${suite.id}] skipped: ${spent} of ${tokenCap} input tokens are spent`);
      continue;
    }
    const directory = path.join(outRoot, suite.id);
    const session = await openSession(invoke, suite, path.join(instance.identity.userData, 'eval-projects', suite.id));
    const turn = await runTurn(invoke, session, suite.prompt[options.lang], tokenCap - spent);
    fs.cpSync(session.sessionPath, directory, { recursive: true });
    const usage = measure(directory);
    spent += usage.inputTokens;
    const graded = turn.status === 'complete' ? gradeSession(directory, suite) : null;
    if (graded) printGrade(suite, graded);
    const right = graded?.answers.results.filter((item) => item.passed).length ?? 0;
    results.push({ suite: suite.id, ...turn, right, questions: suite.tasks.length, ...usage });
    console.log(`[eval:${suite.id}] ${JSON.stringify(results.at(-1))}`);
    fs.writeFileSync(
      path.join(outRoot, 'results.json'),
      `${JSON.stringify({ provider: options.provider, model: options.model, reasoning: options.reasoning, without: options.without ?? null, results }, null, 2)}\n`,
    );
  }
} finally {
  await instance.dispose();
  log.end();
}
console.table(results);
