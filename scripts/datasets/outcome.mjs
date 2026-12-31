/**
 * Whether a session's outcome can be verified from records the model cannot write on its own authority, and the ground
 * truth a benchmark task may be scored against.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { appSource } from '../lib/appSource.mjs';
import { nestedExchangesOf } from '../lib/nestedCalls.mjs';
import { Rejection } from './reject.mjs';
import { textOf } from './trace.mjs';

const { parseKnowledgeFrontmatter } = appSource('main/knowledge/knowledgeCardSchema');

const EXPERIMENT_STEPS = ['baseline', 'intervention', 'variant', 'rollback', 'restored'];
const REVIEWED = new Set(['verified', 'promoted']);
const FAULT_LEVELS = new Set([
  'replay_counterfactual',
  'runtime_counterfactual',
  'cross_scene',
  'cross_device',
  'expert_reviewed',
]);

function experimentPassed(record, experiment) {
  if (!['recorded', 'rolled_back'].includes(experiment.status) || experiment.result?.accepted !== true) return false;
  return EXPERIMENT_STEPS.every((step) => {
    const ref = experiment.executionEvidence?.[step];
    if (!ref) return false;
    try {
      record.artifacts.read(ref.uri, ref.expectedHash);
      return true;
    } catch (error) {
      if (!(error instanceof Rejection)) throw error;
      return false;
    }
  });
}

/** The disposition of the last accepted `turn_complete` of the visible conversation. */
export function lastDisposition(turns) {
  const results = turns
    .flatMap((turn) => turn.messages)
    .filter((message) => message.role === 'toolResult' && message.toolName === 'turn_complete' && !message.isError)
    .filter((message) => !message.details?.dryRun);
  return results.at(-1)?.details?.disposition ?? null;
}

/** The visible turn whose `investigation_write` wrote this version of the report. */
function reportTurnOf(record, envelopes, artifactId) {
  const wrote = (result) =>
    result.role === 'toolResult' &&
    result.toolName === 'investigation_write' &&
    !result.isError &&
    (envelopes.get(result.toolCallId)?.details ?? result.details)?.manifest?.artifactId === artifactId;
  return record.visibleTurns.find((turn) =>
    [...turn.messages, ...nestedExchangesOf(turn.messages).map((exchange) => exchange.result)].some(wrote),
  );
}

/**
 * Under a mission the host accepts `completed` only when the report and its evidence pass the completion gate, so the
 * declaration must be that of the turn that wrote the report: a later turn's says nothing about it.
 */
function reportCompleted(record, trace) {
  if (!trace.report) return false;
  const written = record.records.filter(({ entry }) => entry.recordType === 'InvestigationReport').at(-1);
  const turn = reportTurnOf(record, record.artifacts.envelopes(), written.entry.artifactId);
  if (!turn || lastDisposition([turn]) !== 'completed') return false;
  const linked = new Set(
    trace.evidence
      .filter((item) => item.artifacts.some((artifact) => artifact.status === 'linked'))
      .map((item) => item.evidenceId),
  );
  return trace.report.evidenceIds.length > 0 && trace.report.evidenceIds.every((id) => linked.has(id));
}

/** A candidate of this session that a person has since written to a knowledge space as verified or promoted. */
function reviewedKnowledge(record, knowledgeDirs) {
  const wanted = record.candidates.map(({ candidate }) => candidate.card);
  if (!wanted.length) return false;
  return knowledgeDirs.some((dir) =>
    wanted.some((card) => {
      const file = path.join(dir, card.relativePath);
      if (!file.startsWith(path.resolve(dir) + path.sep) || !fs.existsSync(file)) return false;
      const written = parseKnowledgeFrontmatter(fs.readFileSync(file, 'utf8'), {
        spaceId: card.spaceId,
        relativePath: card.relativePath,
      });
      return written !== null && written.title === card.title && REVIEWED.has(written.lifecycle);
    }),
  );
}

/** `verified` names what verified it; `failed` is an attempt that ended without a result; the rest is `unverified`. */
export function outcomeOf(record, trace, knowledgeDirs = []) {
  const verifiedBy = [
    trace.experiments.some((experiment) => experimentPassed(record, experiment)) && 'experiment',
    reportCompleted(record, trace) && 'completed-report',
    reviewedKnowledge(
      record,
      knowledgeDirs.map((dir) => path.resolve(dir)),
    ) && 'reviewed-knowledge',
  ].filter(Boolean);
  if (verifiedBy.length) return { outcome: 'verified', verifiedBy };
  const disposition = lastDisposition(record.visibleTurns);
  const failed =
    record.visibleTurns.at(-1).status !== 'complete' || (disposition !== null && disposition !== 'completed');
  return { outcome: failed ? 'failed' : 'unverified', verifiedBy };
}

const CaseSchema = z.looseObject({
  capture: z.string(),
  groundTruth: z.string(),
  prompt: z.record(z.string(), z.string()),
  tasks: z
    .array(z.object({ id: z.string(), name: z.string(), expected: z.string(), accept: z.array(z.string()) }))
    .min(1),
  requiredToolCalls: z.array(z.object({ name: z.string(), args: z.record(z.string(), z.unknown()) })).optional(),
});

/** Eval case files the caller trusts as ground truth, in the shape `eval-investigation.mjs` reads. */
export const loadGroundTruth = (files) =>
  files.map((file) => CaseSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8'))));

export const taskOf = (turns) => textOf(turns[0].messages.find((message) => message.role === 'user')?.content).trim();

/** A supplied case answers this session when both its capture hash and its prompt are the session's own. */
function suppliedTruth(record, trace, cases) {
  const task = taskOf(record.visibleTurns);
  return cases.find(
    (entry) =>
      Object.values(entry.prompt).some((prompt) => prompt.trim() === task) &&
      trace.environment.captures.some((capture) => entry.capture.includes(capture.sha256)),
  );
}

/** The faulting events a verified session established by changing and restoring the replay; nothing is inferred. */
function establishedEvents(trace) {
  const events = trace.claims
    .map(({ claim }) => claim)
    .filter((claim) => claim.claimKind === 'causal_conclusion' && FAULT_LEVELS.has(claim.verification))
    .filter((claim) => claim.decision?.verdict !== 'reject')
    .map((claim) => claim.scope.eventId)
    .filter((eventId) => /^\d+$/u.test(eventId ?? ''));
  return [...new Set(events)];
}

export function groundTruthOf(record, trace, outcome, cases) {
  const supplied = suppliedTruth(record, trace, cases);
  if (supplied) return { source: 'supplied-case', ...supplied };
  if (outcome.outcome !== 'verified') return null;
  const events = establishedEvents(trace);
  const task = taskOf(record.visibleTurns);
  if (events.length !== 1 || !task) return null;
  return {
    source: 'verified-causal-claim',
    groundTruth: 'The faulting event of a causal claim this session verified by a replay counterfactual.',
    prompt: {
      en: `${task}\n\nEnd with one line in the form \`Q1: <faulting event id>\`.`,
      'zh-CN': `${task}\n\n最后单独一行，按 \`Q1: <出错的事件 ID>\` 回答。`,
    },
    tasks: [{ id: 'Q1', name: 'faulting event', expected: events[0], accept: [`(?<![0-9])${events[0]}(?![0-9])`] }],
    requiredToolCalls: [],
  };
}
