#!/usr/bin/env node
/**
 * Curates datasets from recorded sessions on this machine. Nothing is sent anywhere; see
 * docs/product/session-datasets.md.
 *
 *   node scripts/datasets/cli.mjs authorize --session <id> --use knowledge,benchmark,training [--problem-class <name>]
 *   node scripts/datasets/cli.mjs revoke    --session <id> [--use <uses>]
 *   node scripts/datasets/cli.mjs list
 *   node scripts/datasets/cli.mjs trace     --session <id>
 *   node scripts/datasets/cli.mjs export    --use <use> --out <dir> [--force] [--exclude-provider <id>]...
 *        [--knowledge <space-dir>]... [--ground-truth <case.json>]... [--llm-calls <dir>]...
 *
 * Every command takes `--sessions <dir>`; the default is the application's own sessions directory.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { authorize, readAuthorization, revoke, USES } from './authorization.mjs';
import { exportDataset } from './curate.mjs';
import { defaultSessionsRoot, findSessionDir, listSessionDirs, loadSession } from './record.mjs';
import { Rejection } from './reject.mjs';
import { traceSession } from './trace.mjs';

const OPTIONS = {
  sessions: { type: 'string' },
  session: { type: 'string' },
  use: { type: 'string' },
  'problem-class': { type: 'string' },
  out: { type: 'string' },
  force: { type: 'boolean' },
  'exclude-provider': { type: 'string', multiple: true },
  knowledge: { type: 'string', multiple: true },
  'ground-truth': { type: 'string', multiple: true },
  'llm-calls': { type: 'string', multiple: true },
};

function required(values, name) {
  if (!values[name]) throw new Error(`--${name} is required`);
  return values[name];
}

function usesOf(value) {
  const uses = value.split(',').map((use) => use.trim());
  const unknown = uses.filter((use) => !USES.includes(use));
  if (unknown.length) throw new Error(`Unknown use ${unknown.join(', ')}; the uses are ${USES.join(', ')}`);
  return uses;
}

function status(dir) {
  try {
    return readAuthorization(dir)?.uses.join(',') ?? 'not authorized';
  } catch (error) {
    if (!(error instanceof Rejection)) throw error;
    return error.reason;
  }
}

const COMMANDS = {
  authorize(values, root) {
    const dir = findSessionDir(root, required(values, 'session'));
    const mark = authorize(dir, usesOf(required(values, 'use')), { problemClass: values['problem-class'] });
    return [`${path.basename(dir)}: ${mark.uses.join(',')}`];
  },
  revoke(values, root) {
    const dir = findSessionDir(root, required(values, 'session'));
    const left = revoke(dir, values.use ? usesOf(values.use) : USES);
    return [`${path.basename(dir)}: ${left.join(',') || 'not authorized'}`];
  },
  list: (values, root) => listSessionDirs(root).map((dir) => `${path.basename(dir)}  ${status(dir)}`),
  trace(values, root) {
    const dir = findSessionDir(root, required(values, 'session'));
    return [JSON.stringify(traceSession(loadSession(dir)), null, 2)];
  },
  export(values, root) {
    const [use, ...more] = usesOf(required(values, 'use'));
    if (more.length) throw new Error('export takes one --use');
    const { manifest, target, leftOut } = exportDataset({
      use,
      sessionsRoot: root,
      outDir: path.resolve(required(values, 'out')),
      force: values.force,
      excludeProviders: values['exclude-provider'],
      knowledgeDirs: values.knowledge,
      groundTruthFiles: values['ground-truth'],
      llmCallDirs: values['llm-calls'],
    });
    const { sessions, exported } = manifest.stages;
    return [
      `${use}: exported ${exported} of ${sessions} sessions to ${target}`,
      ...Object.entries(manifest.rejected).map(([reason, count]) => `  left out, ${reason}: ${count}`),
      ...leftOut.map(({ session, reason, detail }) => `    ${session} ${reason}: ${detail}`),
    ];
  },
};

export function run(argv, print = (line) => console.log(line)) {
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  const command = COMMANDS[positionals[0]];
  if (!command || positionals.length !== 1)
    throw new Error(`Usage: node scripts/datasets/cli.mjs <${Object.keys(COMMANDS).join('|')}> [options]`);
  command(values, values.sessions ? path.resolve(values.sessions) : defaultSessionsRoot()).forEach(print);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
