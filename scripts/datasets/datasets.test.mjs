import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appSource } from '../lib/appSource.mjs';
import { authorize, readAuthorization, revoke, USES } from './authorization.mjs';
import { run } from './cli.mjs';
import { exportDataset } from './curate.mjs';
import { deduplicate } from './dedup.mjs';
import { loadSession } from './record.mjs';
import { redactSample } from './redact.mjs';
import { traceSession } from './trace.mjs';
import {
  CAPTURE_SHA,
  DEFAULT_STATEMENT,
  DEFAULT_TASK,
  FAKE_KEY,
  FINGERPRINT,
  PRIVATE_TEXT,
  writeSession,
  writeSnapshots,
} from './fixtures.mjs';

const { ingestKnowledge } = appSource('main/knowledge/knowledgeIngest');
const evalScript = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'eval-investigation.mjs');
const NAMES = { users: ['janedoe'], hosts: ['janes-laptop'] };
const LEAKS = /janedoe|Jane Doe|example\.com|10\.20\.30\.40|buildbox|hunter2|captures\/|proj_1|sess_/u;

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-datasets-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { sessionsRoot: path.join(root, 'sessions'), outDir: path.join(root, 'out'), root };
}

const read = (result, name) => fs.readFileSync(path.join(result.target, name), 'utf8');

function assertManifestMatches(result) {
  const manifest = JSON.parse(read(result, 'manifest.json'));
  for (const file of manifest.files)
    assert.equal(crypto.createHash('sha256').update(read(result, file.name)).digest('hex'), file.sha256);
  return manifest;
}

test('follows a claim to the exact calls behind it, a nested one included', (t) => {
  const { sessionsRoot } = workspace(t);
  const trace = traceSession(loadSession(writeSession(sessionsRoot, 'sess_a')));
  assert.deepEqual(trace.environment.appVersions, ['1.2.3']);
  assert.deepEqual(trace.environment.missions, ['gpu-debugger']);
  assert.deepEqual(trace.environment.models, ['acme/model-1']);
  assert.deepEqual(trace.environment.definitionsFingerprints, [FINGERPRINT]);
  const [{ claim, evidence }] = trace.claims;
  assert.equal(claim.statement, DEFAULT_STATEMENT);
  const [rootCall, nestedCall] = evidence.map((item) => item.artifacts[0].call);
  assert.equal(evidence[0].replay.adapter, 'llvmpipe');
  assert.equal(rootCall.toolCallId, 'c1');
  assert.equal(rootCall.origin, 'model');
  assert.deepEqual(rootCall.arguments, { operation: 'pipeline.get_state', args: { event_id: 11 } });
  assert.equal(rootCall.receipt.body.operation, 'pipeline.get_state');
  assert.equal(rootCall.receipt.signature, 'not-verified-offline');
  assert.equal(rootCall.gpu.traceId, 'trace-root');
  assert.equal(rootCall.gpu.captureSha256, CAPTURE_SHA);
  assert.equal(rootCall.gpu.replayBackend, 'local');
  assert.equal(nestedCall.toolCallId, 's1/1');
  assert.equal(nestedCall.origin, 'nested');
  assert.equal(nestedCall.parentToolCallId, 's1');
  assert.equal(nestedCall.gpu.traceId, 'trace-nested');
  assert.equal(trace.report.title, 'Blending is off');
  assert.match(trace.finalAnswer, /Q1: 11/u);
});

test('reports an altered artifact instead of linking it', (t) => {
  const { sessionsRoot } = workspace(t);
  const dir = writeSession(sessionsRoot, 'sess_a');
  fs.appendFileSync(path.join(dir, 'session-artifacts', 'tool-outputs', 'gpu-receipt-1.json'), ' ');
  const trace = traceSession(loadSession(dir));
  assert.equal(trace.claims[0].evidence[0].artifacts[0].status, 'artifact-hash-mismatch');
});

test('exports nothing without authorization, and only the uses granted', (t) => {
  const { sessionsRoot, outDir } = workspace(t);
  const first = writeSession(sessionsRoot, 'sess_a');
  writeSession(sessionsRoot, 'sess_b');
  const none = exportDataset({ use: 'training', sessionsRoot, outDir });
  assert.deepEqual(none.manifest.rejected, { 'not-authorized': 2 });
  assert.deepEqual(none.manifest.files, []);
  assert.deepEqual(fs.readdirSync(none.target), ['manifest.json']);

  authorize(first, ['benchmark']);
  const other = exportDataset({ use: 'knowledge', sessionsRoot, outDir });
  assert.deepEqual(other.manifest.rejected, { 'not-authorized': 1, 'use-not-authorized': 1 });
  assert.equal(other.manifest.stages.authorized, 0);
});

test('a revoked authorization takes the session out of later exports', (t) => {
  const { sessionsRoot, outDir } = workspace(t);
  const dir = writeSession(sessionsRoot, 'sess_a');
  authorize(dir, USES);
  assert.equal(exportDataset({ use: 'knowledge', sessionsRoot, outDir }).manifest.stages.exported, 1);
  assert.deepEqual(revoke(dir, ['knowledge']), ['benchmark', 'training']);
  const after = exportDataset({ use: 'knowledge', sessionsRoot, outDir, force: true });
  assert.deepEqual(after.manifest.rejected, { 'use-not-authorized': 1 });
  assert.deepEqual(fs.readdirSync(after.target), ['manifest.json']);
  revoke(dir);
  assert.equal(readAuthorization(dir), null);
});

test('writes the three export shapes, redacted, with matching manifest hashes', (t) => {
  const { sessionsRoot, outDir, root } = workspace(t);
  const dir = writeSession(sessionsRoot, 'sess_a', { note: PRIVATE_TEXT });
  authorize(dir, USES, { problemClass: 'blending' });
  const llmCallDirs = [writeSnapshots(root, ['sess_a'])];
  const options = { sessionsRoot, outDir, names: NAMES, llmCallDirs };

  const knowledge = exportDataset({ ...options, use: 'knowledge' });
  assertManifestMatches(knowledge);
  const imported = ingestKnowledge(read(knowledge, 'candidates.yaml'), { spaceId: 'staging' });
  assert.deepEqual(
    imported.items.map((item) => item.status),
    ['draft'],
  );
  assert.equal(imported.items[0].record.scope.api, 'Vulkan');

  const benchmark = exportDataset({ ...options, use: 'benchmark' });
  const [caseFile] = assertManifestMatches(benchmark).files;
  const entry = JSON.parse(read(benchmark, caseFile.name));
  assert.equal(entry.capture, `frame.rdc (sha256 ${CAPTURE_SHA})`);
  assert.deepEqual(entry.allowedTools, ['gpu', 'investigation_write', 'tool_script', 'turn_complete']);
  assert.equal(entry.tasks[0].expected, '11');
  assert.ok(new RegExp(entry.tasks[0].accept[0], 'u').test('event 11.'));
  assert.ok(!new RegExp(entry.tasks[0].accept[0], 'u').test('event 111'));
  const prompt = spawnSync(
    process.execPath,
    [evalScript, '--print-prompt', '--lang', 'en', '--tasks', path.join(benchmark.target, caseFile.name)],
    { encoding: 'utf8' },
  );
  assert.equal(prompt.status, 0, prompt.stderr);
  assert.ok(prompt.stdout.includes(DEFAULT_TASK));

  const training = exportDataset({ ...options, use: 'training' });
  const manifest = assertManifestMatches(training);
  const lines = read(training, 'conversations.jsonl').trim().split('\n');
  assert.equal(lines.length, 1);
  const sample = JSON.parse(lines[0]);
  assert.deepEqual(
    sample.tools.map((tool) => tool.name),
    ['gpu', 'investigation_write', 'tool_script', 'turn_complete'],
  );
  assert.deepEqual(
    sample.messages.map((message) => message.role),
    ['user', 'assistant', 'tool', 'tool', 'assistant', 'tool', 'assistant', 'tool', 'assistant'],
  );
  assert.deepEqual(sample.providers, ['acme/model-1']);
  assert.equal(sample.labels.problemClass, 'blending');
  assert.equal(sample.labels.graphicsApi, 'Vulkan');
  assert.equal(sample.labels.gpuVendor, 'software');
  assert.equal(sample.labels.usedToolScript, true);
  assert.deepEqual(sample.labels.toolCalls, { model: 4, nested: 1, delegated: 0 });
  assert.deepEqual(sample.labels.tokens, { inputTokens: 100, outputTokens: 20 });
  assert.ok(!lines[0].includes('private reasoning'));
  assert.ok(!lines[0].includes('s1/1'));
  assert.deepEqual(manifest.definitionsFingerprints, [FINGERPRINT]);
  assert.match(manifest.samples[0].authorization.sessionHash, /^[a-f0-9]{64}$/u);

  for (const result of [knowledge, benchmark, training])
    for (const name of fs.readdirSync(result.target)) {
      const exported = read(result, name);
      assert.doesNotMatch(exported, LEAKS, `${result.target}/${name}`);
      assert.ok(!exported.includes(FAKE_KEY));
    }
  assert.throws(() => exportDataset({ ...options, use: 'training' }), /pass --force/u);
});

test('gives one value one placeholder and rejects what it cannot prove redacted', () => {
  const redacted = redactSample(
    { a: PRIVATE_TEXT, b: '/home/janedoe/captures/frame.rdc on janes-laptop', deviceId: 'emulator-5554' },
    { names: NAMES, sessionIds: ['sess_abc'] },
  );
  assert.doesNotMatch(JSON.stringify(redacted), LEAKS);
  assert.match(redacted.a, /^<path-\d> and <path-\d> and <email-1> and <ip-1> and <url-1> and <host-\d> and/u);
  // The same path gets the same placeholder wherever it appears in the sample.
  assert.ok(redacted.b.startsWith(`${redacted.a.split(' ')[0]} on <host-`), redacted.b);
  assert.equal(redacted.deviceId, '<device-1>');
  for (const text of [String.raw`\\fileserver\share\a.bin`, 'cwd:\\n/srv/secret/x', '~/notes.txt'])
    assert.match(redactSample({ text }, { names: NAMES }).text, /<path-1>/u, text);
  const prose = redactSample(
    { text: 'run /home/janedoe then janedoe opened /opt/x and compared it with b.frag' },
    { names: NAMES },
  );
  assert.doesNotMatch(prose.text, /janedoe/u);
  assert.ok(prose.text.endsWith('and compared it with b.frag'), prose.text);
  for (const value of ['session://tool-outputs/a.json', 'std::vector<float>', 'a // comment and a / b'])
    assert.equal(redactSample({ value }, { names: NAMES }).value, value);
  assert.throws(() => redactSample({ blob: 'A'.repeat(600) }), { reason: 'binary-content' });
  assert.throws(() => redactSample({ type: 'image', data: 'AAAA' }), { reason: 'binary-content' });
  assert.throws(() => redactSample({ bytes: 'a\u0000b' }), { reason: 'binary-content' });
  // A doubled backslash the patterns do not read as a share still looks like one, so the sample is not exported.
  assert.throws(() => redactSample({ text: String.raw`split on \\n` }), { reason: 'redaction-unproven' });
});

test('rejects a session with an unparsable record or a binary message, with the reason', (t) => {
  const { sessionsRoot, outDir } = workspace(t);
  const broken = writeSession(sessionsRoot, 'sess_a');
  fs.appendFileSync(path.join(broken, 'session-context.jsonl'), '{"torn\n');
  const binary = writeSession(sessionsRoot, 'sess_b', {
    image: { type: 'image', data: 'AAAA', mimeType: 'image/png' },
  });
  authorize(broken, USES);
  authorize(binary, USES);
  const result = exportDataset({ use: 'knowledge', sessionsRoot, outDir, names: NAMES });
  assert.deepEqual(result.manifest.rejected, { 'unparsable-record': 1 });
  const training = exportDataset({ use: 'training', sessionsRoot, outDir, names: NAMES });
  assert.deepEqual(training.manifest.rejected, { 'unparsable-record': 1, 'binary-content': 1 });
});

test('keeps unverified sessions out, and admits failed attempts to benchmark only with a supplied truth', (t) => {
  const { sessionsRoot, outDir, root } = workspace(t);
  authorize(writeSession(sessionsRoot, 'sess_a', { verified: false }), USES);
  for (const use of ['knowledge', 'training'])
    assert.deepEqual(exportDataset({ use, sessionsRoot, outDir }).manifest.rejected, { 'outcome-failed': 1 });
  const without = exportDataset({ use: 'benchmark', sessionsRoot, outDir, force: true });
  assert.deepEqual(without.manifest.rejected, { 'no-scorable-ground-truth': 1 });

  const truth = {
    id: 'glass',
    capture: `frame.rdc (sha256 ${CAPTURE_SHA})`,
    groundTruth: 'read by hand',
    prompt: { en: DEFAULT_TASK },
    tasks: [{ id: 'Q1', name: 'draw', expected: '11', accept: ['\\b11\\b'] }],
  };
  const file = path.join(root, 'truth.json');
  fs.writeFileSync(file, JSON.stringify(truth));
  const result = exportDataset({ use: 'benchmark', sessionsRoot, outDir, force: true, groundTruthFiles: [file] });
  const [entry] = result.manifest.files;
  const written = JSON.parse(read(result, entry.name));
  assert.equal(written.truthSource, 'supplied-case');
  assert.equal(written.sessionOutcome, 'failed');
  assert.deepEqual(written.tasks, truth.tasks);
});

test('drops exact and near duplicates and honours an excluded provider', (t) => {
  const { sessionsRoot, outDir } = workspace(t);
  const long = `${DEFAULT_STATEMENT} ${Array.from({ length: 60 }, (_, index) => `detail${index}`).join(' ')}`;
  authorize(writeSession(sessionsRoot, 'sess_a', { statement: long, createdAt: 1 }), USES);
  authorize(writeSession(sessionsRoot, 'sess_b', { statement: long.toUpperCase(), createdAt: 2 }), USES);
  authorize(writeSession(sessionsRoot, 'sess_c', { statement: `${long} extra`, createdAt: 3 }), USES);
  authorize(writeSession(sessionsRoot, 'sess_d', { statement: 'Another cause entirely.', createdAt: 4 }), USES);
  const result = exportDataset({ use: 'knowledge', sessionsRoot, outDir });
  assert.deepEqual(result.manifest.rejected, { 'exact-duplicate': 1, 'near-duplicate': 1 });
  assert.equal(result.manifest.stages.exported, 2);

  const excluded = exportDataset({ use: 'knowledge', sessionsRoot, outDir, force: true, excludeProviders: ['acme'] });
  assert.deepEqual(excluded.manifest.rejected, { 'provider-excluded': 4 });
  assert.deepEqual(deduplicate([{ content: 'a b c' }, { content: 'x y z' }]).dropped, []);
});

test('the command line grants, lists and exports, and says what it left out', (t) => {
  const { sessionsRoot, outDir } = workspace(t);
  writeSession(sessionsRoot, 'sess_a');
  writeSession(sessionsRoot, 'sess_b');
  const lines = [];
  const cli = (...args) => run([...args, '--sessions', sessionsRoot], (line) => lines.push(line));
  cli('authorize', '--session', 'sess_a', '--use', 'knowledge,training');
  cli('list');
  cli('export', '--use', 'knowledge', '--out', outDir);
  cli('revoke', '--session', 'sess_a');
  assert.deepEqual(lines.slice(0, 3), [
    'sess_a: knowledge,training',
    'sess_a  knowledge,training',
    'sess_b  not authorized',
  ]);
  assert.match(lines[3], /^knowledge: exported 1 of 2 sessions/u);
  assert.ok(lines.includes('  left out, not-authorized: 1'));
  assert.equal(lines.at(-1), 'sess_a: not authorized');
  assert.throws(() => cli('authorize', '--session', 'sess_a', '--use', 'resale'), /Unknown use/u);
  assert.throws(() => cli('export', '--use', 'knowledge'), /--out is required/u);
});

const SECRET = 'Zq9x'.repeat(9);
const SERIAL = 'R58M42ABCDE';

test('removes credentials in every written form, or refuses the sample', () => {
  for (const text of [
    `export NPM_TOKEN=npm_${SECRET}`,
    `HF_TOKEN=hf_${SECRET}`,
    `GITLAB_TOKEN=glpat-${SECRET}`,
    `API_TOKEN: ${SECRET}`,
    `{"password":"${SECRET}!"}`,
    `{"api_key": "${SECRET}"}`,
    `{"Authorization":"Basic ${SECRET}"}`,
    `{"token":"${SECRET}"}`,
    `aws_secret_access_key = ${SECRET}`,
    `Pwd=${SECRET}`,
    `curl -u bob:${SECRET} host`,
  ])
    assert.ok(!redactSample({ text }, { names: NAMES }).text.includes(SECRET), text);
});

test('removes device serials written inside strings', () => {
  for (const text of [
    JSON.stringify({ replayDeviceId: SERIAL }),
    JSON.stringify(JSON.stringify({ replayDeviceId: SERIAL })),
    `List of devices attached\n${SERIAL}\tdevice\n\n`,
    JSON.stringify({ stdout: `List of devices attached\n${SERIAL}\tunauthorized\n` }),
    `${SERIAL}          device usb:1-1 product:x model:y`,
    `adb -s ${SERIAL} shell getprop`,
    `ANDROID_SERIAL=${SERIAL} adb shell`,
  ]) {
    const redacted = redactSample({ text, later: `opened ${SERIAL}` }, { names: NAMES });
    assert.ok(!JSON.stringify(redacted).includes(SERIAL), text);
  }
  // A kept `PWD=` whose directory became a placeholder is not mistaken for a password afterwards.
  assert.match(redactSample({ env: 'PWD=/home/janedoe/x' }, { names: NAMES }).env, /^PWD=<path-1>$/u);
  const table = 'name\tdevice\nserial: string';
  assert.equal(redactSample({ table }, { names: NAMES }).table, table);
});

test('removes forward-slash shares and paths glued to a compiler flag', () => {
  for (const text of [
    '//fileserver/share/bob/secret.txt',
    'open "//fileserver/share/bob/secret.txt" now',
    String.raw`link -LC:\acme\lib`,
    'link -LC:/acme/lib',
    'cc -I/opt/acme/include',
  ])
    assert.doesNotMatch(redactSample({ text }, { names: NAMES }).text, /acme|bob|fileserver/u, text);
});

test('redacts the provider and model ids of an export', (t) => {
  const { sessionsRoot, outDir, root } = workspace(t);
  const model = '/srv/janedoe/models/private.gguf';
  const dir = writeSession(sessionsRoot, 'sess_a', { model });
  authorize(dir, USES);
  const llmCallDirs = [writeSnapshots(root, ['sess_a'])];
  const result = exportDataset({ use: 'training', sessionsRoot, outDir, names: NAMES, llmCallDirs });
  for (const name of fs.readdirSync(result.target)) assert.doesNotMatch(read(result, name), /janedoe|private\.gguf/u);
  assert.match(result.manifest.samples[0].providers[0], /^acme\/<path-\d+>$/u);
});

test('takes the disposition of a report from the turn that wrote it', (t) => {
  const { sessionsRoot, outDir } = workspace(t);
  authorize(writeSession(sessionsRoot, 'sess_a', { verified: false, followUp: true }), USES);
  const result = exportDataset({ use: 'knowledge', sessionsRoot, outDir });
  assert.deepEqual(result.manifest.rejected, { 'outcome-unverified': 1 });
});
