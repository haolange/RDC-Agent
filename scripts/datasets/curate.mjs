/** select -> authorize -> redact -> deduplicate -> label -> export, over the sessions of one sessions directory. */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { loadSnapshots } from '../lib/requestSnapshots.mjs';
import { readAuthorization } from './authorization.mjs';
import { deduplicate, NEAR_DUPLICATE_SIMILARITY } from './dedup.mjs';
import { EXPORTERS } from './exporters.mjs';
import { labelsOf } from './labels.mjs';
import { groundTruthOf, loadGroundTruth, outcomeOf } from './outcome.mjs';
import { listSessionDirs, loadSession, sha256 } from './record.mjs';
import { redactSample } from './redact.mjs';
import { Rejection } from './reject.mjs';
import { providerIdsOf } from './sample.mjs';
import { traceSession } from './trace.mjs';

export const MANIFEST_FILE = 'manifest.json';

const sessionHash = (dir) => sha256(path.basename(dir));

/** One authorized session through selection and redaction; throws the reason it is left out. */
function prepare(dir, mark, context) {
  const { use, exporter, excludeProviders, knowledgeDirs, cases, snapshots, names } = context;
  const record = loadSession(dir);
  const providers = providerIdsOf(record);
  if (providers.some((provider) => excludeProviders.includes(provider)))
    throw new Rejection('provider-excluded', providers.join(', '));
  const trace = traceSession(record);
  const outcome = outcomeOf(record, trace, knowledgeDirs);
  if (exporter.needsVerified && outcome.outcome !== 'verified')
    throw new Rejection(`outcome-${outcome.outcome}`, `${use} takes only verified outcomes`);
  const truth = use === 'benchmark' ? groundTruthOf(record, trace, outcome, cases) : null;
  const labels = labelsOf({ record, trace, outcome, problemClass: mark.problemClass });
  const source = { record, trace, outcome, truth, labels, snapshots };
  const value = exporter.sample(source);
  const identity = {
    sessionIds: [record.session.sessionId, record.session.projectId],
    ...(names ? { names } : {}),
  };
  // A supplied case was written as ground truth; redacting it would change its prompt and accept patterns.
  const { supplied, ...own } = value;
  // Provider and model apart: a local model id is often a path, which `provider/path` would hide from the patterns.
  const models = trace.environment.models.map((model) => {
    const slash = model.indexOf('/');
    return [model.slice(0, slash), model.slice(slash + 1)];
  });
  const redacted = redactSample({ ...own, labels, models, content: exporter.contentKey(source) }, identity);
  const { labels: redactedLabels, models: redactedModels, content, ...redactedValue } = redacted;
  return {
    id: sessionHash(dir).slice(0, 16),
    sessionHash: sessionHash(dir),
    createdAt: record.session.createdAt,
    value: supplied ? { ...redactedValue, supplied } : redactedValue,
    labels: redactedLabels,
    content,
    providers: redactedModels.map((model) => model.join('/')),
    fingerprints: trace.environment.definitionsFingerprints,
    appVersions: trace.environment.appVersions,
    authorization: { sessionHash: sessionHash(dir), uses: mark.uses, grantedAt: mark.grantedAt },
  };
}

function select(sessionDirs, context) {
  const rejected = [];
  const prepared = [];
  for (const dir of sessionDirs) {
    try {
      const mark = readAuthorization(dir);
      if (!mark) throw new Rejection('not-authorized');
      if (!mark.uses.includes(context.use)) throw new Rejection('use-not-authorized');
      prepared.push(prepare(dir, mark, context));
    } catch (error) {
      if (!(error instanceof Rejection)) throw error;
      rejected.push({ session: path.basename(dir), reason: error.reason, detail: error.message });
    }
  }
  return { prepared, rejected };
}

const countBy = (values) => values.reduce((counts, value) => ({ ...counts, [value]: (counts[value] ?? 0) + 1 }), {});
const distinct = (values) => [...new Set(values)].sort();

function manifestOf({ use, total, rejected, dropped, kept, files, excludeProviders }) {
  const reasons = countBy(rejected.map(({ reason }) => reason));
  const unauthorized = (reasons['not-authorized'] ?? 0) + (reasons['use-not-authorized'] ?? 0);
  return {
    use,
    createdAt: new Date().toISOString(),
    nearDuplicateSimilarity: NEAR_DUPLICATE_SIMILARITY,
    excludedProviders: excludeProviders,
    stages: {
      sessions: total,
      authorized: total - unauthorized,
      selected: total - rejected.length,
      deduplicated: kept.length,
      exported: kept.length,
    },
    rejected: { ...reasons, ...countBy(dropped.map(({ reason }) => reason)) },
    samples: kept.map(({ id, providers, authorization }) => ({ id, providers, authorization })),
    definitionsFingerprints: distinct(kept.flatMap((sample) => sample.fingerprints)),
    appVersions: distinct(kept.flatMap((sample) => sample.appVersions)),
    files: files.map(({ name, text }) => ({ name, sha256: sha256(text) })),
  };
}

const PreviousManifestSchema = z.looseObject({
  files: z.array(z.looseObject({ name: z.string().regex(/^[\w.-]+$/u) })),
});

/**
 * Refuses to touch an earlier export without `force`. With it, the files that export listed are removed, so a session
 * that has since been revoked or left out does not survive beside the new manifest.
 */
function clearTarget(target, names, force) {
  const manifest = path.join(target, MANIFEST_FILE);
  const previous = fs.existsSync(manifest)
    ? PreviousManifestSchema.parse(JSON.parse(fs.readFileSync(manifest, 'utf8'))).files.map((file) => file.name)
    : [];
  const taken = [...new Set([...names, ...previous])].filter((name) => fs.existsSync(path.join(target, name)));
  if (taken.length && !force) throw new Error(`${target} already holds ${taken.join(', ')}; pass --force to overwrite`);
  for (const name of previous) fs.rmSync(path.join(target, name), { force: true });
}

/**
 * Writes one export under `<outDir>/<use>`. Returns the manifest and why each session was left out; the latter stays
 * with the caller because it names sessions.
 */
export function exportDataset(options) {
  const { use, sessionsRoot, outDir, force = false, excludeProviders = [] } = options;
  const exporter = EXPORTERS[use];
  const sessionDirs = listSessionDirs(sessionsRoot);
  const { prepared, rejected } = select(sessionDirs, {
    use,
    exporter,
    excludeProviders,
    knowledgeDirs: options.knowledgeDirs ?? [],
    cases: loadGroundTruth(options.groundTruthFiles ?? []),
    snapshots: options.llmCallDirs?.length ? loadSnapshots(options.llmCallDirs).snapshots : [],
    names: options.names,
  });
  prepared.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
  const { kept, dropped } = deduplicate(prepared);
  const files = kept.length ? exporter.files(kept) : [];
  const manifest = manifestOf({
    use,
    total: sessionDirs.length,
    rejected,
    dropped,
    kept,
    files,
    excludeProviders,
  });
  const target = path.join(outDir, use);
  clearTarget(target, [...files.map((file) => file.name), MANIFEST_FILE], force);
  fs.mkdirSync(target, { recursive: true });
  for (const { name, text } of files) fs.writeFileSync(path.join(target, name), text);
  fs.writeFileSync(path.join(target, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  return {
    manifest,
    target,
    leftOut: [
      ...rejected,
      ...dropped.map(({ entry, reason, of }) => ({ session: entry.id, reason, detail: `same content as ${of.id}` })),
    ],
  };
}
