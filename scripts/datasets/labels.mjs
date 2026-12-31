/** What a sample is about and how much it took, read from the records; `unknown` where nothing records it. */
import { finalClaimsOf } from './sample.mjs';

const VENDORS = [
  ['nvidia', /nvidia|geforce|quadro/iu],
  ['amd', /\bamd\b|radeon/iu],
  ['intel', /\bintel\b/iu],
  ['arm', /\bmali\b|\barm\b/iu],
  ['qualcomm', /qualcomm|adreno/iu],
  ['apple', /\bapple\b/iu],
  ['software', /llvmpipe|lavapipe|swiftshader|\bwarp\b/iu],
];
const VERIFICATION_ORDER = [
  'observed',
  'reconstructed',
  'differential_supported',
  'replay_counterfactual',
  'runtime_counterfactual',
  'cross_scene',
  'cross_device',
  'expert_reviewed',
];
const COUNTED = ['inputTokens', 'outputTokens'];

const only = (values) => {
  const distinct = [...new Set(values.filter(Boolean))].sort();
  return distinct.length ? distinct.join('+') : 'unknown';
};

/** The API a pipeline read reported, from the stored result text. */
const apiOf = (call) => /"pipeline_state"\s*:\s*\{\s*"api"\s*:\s*"([A-Za-z0-9_]+)"/u.exec(call.result)?.[1];

export function labelsOf({ record, trace, outcome, problemClass }) {
  const claims = finalClaimsOf(trace).map(({ claim }) => claim);
  const scopes = record.candidates.map(({ candidate }) => candidate.card.scope);
  const adapters = trace.evidence.map((item) => item.replay && `${item.replay.adapter} ${item.replay.device}`);
  const rank = Math.max(-1, ...claims.map((claim) => VERIFICATION_ORDER.indexOf(claim.verification)));
  const calls = trace.calls;
  return {
    mission: only([trace.report?.mission ?? record.visibleTurns.at(-1).agentId.replace(/^gpu-/u, '')]),
    graphicsApi: only([
      ...claims.map((claim) => claim.scope.api),
      ...scopes.map((scope) => scope.api),
      ...calls.map(apiOf),
    ]),
    gpuVendor: only([
      ...scopes.map((scope) => scope.gpuVendor),
      ...VENDORS.filter(([, pattern]) => adapters.some((adapter) => adapter && pattern.test(adapter))).map(
        ([vendor]) => vendor,
      ),
    ]),
    gpuArchitecture: only(scopes.map((scope) => scope.gpuArch)),
    problemClass: problemClass ?? 'unlabeled',
    outcome: outcome.outcome,
    verifiedBy: outcome.verifiedBy,
    certainty: {
      verification: VERIFICATION_ORDER[rank] ?? 'none',
      confidence: claims.map((claim) => claim.confidence).sort(),
    },
    tokens: Object.fromEntries(
      COUNTED.map((key) => [key, record.ledger.reduce((total, line) => total + line[key], 0)]),
    ),
    requests: record.ledger.length,
    toolCalls: {
      model: calls.filter((call) => call.origin === 'model').length,
      nested: calls.filter((call) => call.origin === 'nested').length,
      delegated: calls.filter((call) => call.origin === 'delegated').length,
    },
    usedToolScript: calls.some((call) => call.tool === 'tool_script'),
  };
}
