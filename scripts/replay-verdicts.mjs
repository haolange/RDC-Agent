#!/usr/bin/env node
/**
 * Runtime verdict replay (docs/architecture/browser-qa-surface.md): the tool calls a session recorded as errors,
 * judged again by the current code and settings, without a model. Prints one row per call and a summary; only ids,
 * tool names and error codes are printed.
 *
 * Usage:
 *   node scripts/replay-verdicts.mjs <session-dir> [--user-data <dir>] [--project-root <dir>]
 *     [--rdc-catalog <RDC-Tool spec/tool_catalog.json>] [--all-turns] [--json <file>]
 *   node scripts/replay-verdicts.mjs            replays the built-in fixture session (src/main/testing/verdictReplay.test.ts)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const VALUE_OPTIONS = ['--user-data', '--project-root', '--rdc-catalog', '--json'];
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const sessionDir = args.find((arg, index) => !arg.startsWith('--') && !VALUE_OPTIONS.includes(args[index - 1]));

const vitest = (env) =>
  spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'src/main/testing/verdictReplay.test.ts'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 300_000,
  });

if (!sessionDir) {
  const run = vitest({});
  if (run.status !== 0) {
    console.error(`${run.stdout ?? ''}${run.stderr ?? ''}`.slice(-4000));
    process.exit(1);
  }
  console.log('[replay-verdicts] fixture session OK');
  process.exit(0);
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-replay-verdicts-'));
const output = path.join(scratch, 'report.json');
try {
  const resolve = (value) => (value ? path.resolve(value) : undefined);
  const run = vitest({
    ...(option('--user-data') ? { RDC_AGENT_USER_DATA: resolve(option('--user-data')) } : {}),
    RDC_VERDICT_REPLAY: JSON.stringify({
      sessionDir: path.resolve(sessionDir),
      output,
      projectRoot: resolve(option('--project-root')),
      rdcCatalog: resolve(option('--rdc-catalog')),
      allTurns: args.includes('--all-turns'),
    }),
  });
  if (run.status !== 0 || !fs.existsSync(output)) {
    console.error(`${run.stdout ?? ''}${run.stderr ?? ''}`.slice(-4000));
    throw new Error('the replay did not finish');
  }
  const report = JSON.parse(fs.readFileSync(output, 'utf8'));
  if (option('--json')) fs.copyFileSync(output, path.resolve(option('--json')));
  const verdict = (replay) => (replay.code ? `${replay.outcome} ${replay.code}` : replay.outcome);
  const mark = (changed) => (changed === true ? 'CHANGED' : changed === false ? 'same' : '-');
  console.log(`[replay-verdicts] ${report.turns} turn(s), ${report.counts.calls} error result(s)`);
  for (const row of report.rows)
    console.log(
      [
        row.turnId,
        row.callId,
        row.toolName,
        row.recorded,
        row.recordedKind,
        verdict(row.replay),
        mark(row.changed),
      ].join('\t'),
    );
  const { verdicts, changed, unchanged, notReplayable, execution, environment } = report.counts;
  console.log(
    `[replay-verdicts] verdicts ${verdicts} (changed ${changed}, same ${unchanged}); not replayable ${notReplayable}; ` +
      `tool execution failures ${execution}; missing environment ${environment}`,
  );
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
