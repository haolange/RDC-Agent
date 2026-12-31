#!/usr/bin/env node
// Outcome eval: grades a finished session against objective answers read from a real replay (scripts/evals/*.json).
//   node scripts/eval-investigation.mjs --print-prompt [--lang en] [--tasks <file>]
//   node scripts/eval-investigation.mjs <session-directory> [--tasks <file>] [--min-score <0..1>]
//   node scripts/eval-investigation.mjs --faux
//   node scripts/eval-investigation.mjs --self-test
// A session is graded on three things (scripts/lib/evalGrading.mjs):
//   answers     the last completed assistant message plus any InvestigationReport records; each task reads its own
//               `Q<n>:` line;
//   tool calls  every `requiredToolCalls` entry of the suite matches a call in session-context.jsonl (same tool name,
//               arguments containing the listed ones) whose result is not an error; calls made by tool_script count;
//   evidence    every observed source claim a report concludes from cites an EvidenceRecord of the session, and every
//               Evidence artifactRef resolves to a session artifact with the recorded hash. A suite with
//               `requiresReport` fails without a report.
// --faux runs every suite with a recorded native replay (`faux.replay`) through the agent runtime with a scripted
// provider (src/main/testing/investigationFauxEval.test.ts) and grades the sessions it commits; CI runs it with
// --self-test. A real model answers the suites with eval-live.mjs, or run the prompt in the app and point this at the
// session directory.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  accepts,
  allSuites,
  gradeAnswers,
  gradeEvidence,
  gradeSession,
  gradeToolCalls,
  latestCompletedAssistant,
  printGrade,
  readSuite,
  suiteNamed,
} from './lib/evalGrading.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const selectedSuite = () => (args.includes('--tasks') ? readSuite(option('--tasks')) : suiteNamed('vkcube-lavapipe'));

/** The faux turns commit one session per suite into a temporary directory, graded like real ones and then removed. */
function runFaux() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-eval-faux-'));
  try {
    const run = spawnSync(
      process.execPath,
      ['node_modules/vitest/vitest.mjs', 'run', 'src/main/testing/investigationFauxEval.test.ts'],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        env: { ...process.env, GPU_EVAL_FAUX_OUT: directory },
        timeout: 120_000,
      },
    );
    if (run.status !== 0) {
      console.error(`${run.stdout ?? ''}${run.stderr ?? ''}`.slice(-4000));
      throw new Error('a faux turn failed');
    }
    return allSuites()
      .filter((suite) => suite.faux)
      .map((suite) => {
        const graded = gradeSession(path.join(directory, suite.id), suite);
        printGrade(suite, graded);
        return graded.passed;
      })
      .every(Boolean);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** Every suite accepts its own right answers, rejects near misses and names operations GPU Tool has. */
function suiteProblems() {
  const catalog = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'scripts', 'fidelity', 'gpu-tool-guide-catalog.json'), 'utf8'),
  );
  const operations = new Set(catalog.tools.map((tool) => tool.name));
  return allSuites().flatMap((suite) => [
    ...suite.tasks.flatMap((task) => [
      ...[task.expected, ...task.examples.right]
        .filter((answer) => !accepts(task, answer))
        .map((answer) => `${suite.id} ${task.id} rejects the right answer ${JSON.stringify(answer)}`),
      ...task.examples.wrong
        .filter((answer) => accepts(task, answer))
        .map((answer) => `${suite.id} ${task.id} accepts the wrong answer ${JSON.stringify(answer)}`),
      ...Object.entries(suite.prompt)
        .filter(([, prompt]) => !prompt.includes(`\n${task.id} `))
        .map(([language]) => `${suite.id} does not ask ${task.id} in ${language}`),
    ]),
    ...[...(suite.requiredToolCalls ?? []).map((call) => call.args.operation), ...Object.keys(suite.faux?.replay ?? {})]
      .filter((operation) => !operations.has(operation))
      .map((operation) => `${suite.id} names the unknown operation ${operation}`),
  ]);
}

function selfTest() {
  const problems = suiteProblems();
  if (problems.length > 0) {
    console.error(`[eval] suite problems:\n${problems.join('\n')}`);
    return false;
  }
  const { tasks } = suiteNamed('vkcube-lavapipe');
  const answer = ['analysis', ...tasks.map((task) => `${task.id}: ${task.expected}`)].join('\n');
  const rebuilt = latestCompletedAssistant([
    { id: 'assistant', role: 'assistant', status: 'streaming', content: '', createdAt: 1, updatedAt: 1 },
    { op: 'delta', id: 'assistant', patch: { content: 'Q1: draft' }, updatedAt: 2 },
    { op: 'delta', id: 'assistant', patch: { content: answer, status: 'complete' }, updatedAt: 3 },
  ]);
  if (gradeAnswers(rebuilt?.content ?? '', tasks).score !== 1 || gradeAnswers('', tasks).score !== 0) {
    console.error('[eval] answer grading self-test failed');
    return false;
  }
  const observed = (claimId, evidenceIds) => ({ claimId, epistemic: 'observed', evidenceIds });
  const conclusion = (sourceClaimId) => [
    { claimId: `${sourceClaimId}-conclusion`, compactProvenance: [{ sourceClaimId }] },
    { reportContract: {}, claimIds: [`${sourceClaimId}-conclusion`] },
  ];
  const cited = gradeEvidence([{ evidenceId: 'ev-1' }, observed('c-1', ['ev-1']), ...conclusion('c-1')]);
  const dangling = gradeEvidence(
    [
      {
        items: [{ evidenceId: 'ev-2', artifactRefs: [{ uri: 'session://tool-outputs/gone.json', expectedHash: 'x' }] }],
      },
      observed('c-2', ['ev-missing']),
      ...conclusion('c-2'),
    ],
    () => false,
  );
  if (
    cited.uncited.length !== 0 ||
    cited.reports !== 1 ||
    dangling.uncited.join() !== 'c-2' ||
    dangling.danglingRefs.join() !== 'ev-2 -> session://tool-outputs/gone.json'
  ) {
    console.error('[eval] evidence grading self-test failed', { cited, dangling });
    return false;
  }
  const required = [{ name: 'gpu', args: { operation: 'event.get_action_tree' } }];
  const turn = (isError) => [
    {
      messages: [
        {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 't1',
              name: 'gpu',
              arguments: { operation: 'event.get_action_tree', args: {} },
            },
          ],
        },
        { role: 'toolResult', toolCallId: 't1', isError },
      ],
    },
  ];
  const [call] = turn(false)[0].messages[0].content;
  const scripted = [
    { messages: [{ role: 'toolResult', toolCallId: 's1', nestedExchanges: [{ call, result: { isError: false } }] }] },
  ];
  if (
    gradeToolCalls(turn(false), required).missing.length !== 0 ||
    gradeToolCalls(turn(true), required).missing.length !== 1 ||
    gradeToolCalls(scripted, required).missing.length !== 0 ||
    gradeToolCalls([], required).missing.length !== 1
  ) {
    console.error('[eval] tool-call grading self-test failed');
    return false;
  }
  return true;
}

if (args.includes('--print-prompt')) {
  const suite = selectedSuite();
  console.log(suite.prompt[option('--lang', 'zh-CN')] ?? suite.prompt.en);
} else if (args.includes('--self-test')) {
  if (!selfTest()) process.exit(1);
  console.log('[eval] self-test OK');
} else if (args.includes('--faux')) {
  if (!runFaux()) process.exit(1);
  console.log('[eval] faux sessions OK');
} else {
  const directory = args.find(
    (arg) => !arg.startsWith('--') && arg !== option('--tasks') && arg !== option('--min-score'),
  );
  if (!directory)
    throw new Error('usage: eval-investigation.mjs <session-directory> | --faux | --print-prompt | --self-test');
  const suite = selectedSuite();
  const graded = gradeSession(directory, suite, Number(option('--min-score', '0')));
  printGrade(suite, graded);
  process.exit(graded.passed ? 0 : 1);
}
