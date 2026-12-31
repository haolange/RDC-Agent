/**
 * Follows a session's final claims back to what produced them: claim, evidence, session artifact, the exact tool call
 * (the model's own, one a tool made inside another call, or a delegated child's), its arguments, result, signed receipt,
 * GPU Tool trace id, capture and replay device. Reads only what the session already records.
 */
import { z } from 'zod';
import { nestedExchangesOf } from '../lib/nestedCalls.mjs';
import { Rejection } from './reject.mjs';

const ReceiptBodySchema = z.looseObject({
  operation: z.string(),
  definitionsFingerprint: z.string(),
  toolCallId: z.string(),
  turnId: z.string(),
  args: z.record(z.string(), z.unknown()),
  resultHash: z.string(),
  startedAt: z.number(),
  completedAt: z.number(),
});

export const textOf = (content) =>
  typeof content === 'string'
    ? content
    : (content ?? [])
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n');

const jsonOrNull = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** Calls of the committed turns by call id: the model's own and the ones tools made while they ran. */
function journalCalls(turns) {
  const calls = new Map();
  for (const turn of turns) {
    for (const message of turn.messages) {
      if (message.role === 'assistant')
        for (const block of message.content)
          if (block.type === 'toolCall')
            calls.set(block.id, { turnId: turn.turnId, origin: 'model', tool: block.name, args: block.arguments });
      if (message.role === 'toolResult') {
        const call = calls.get(message.toolCallId);
        if (call) call.result = message;
      }
    }
    for (const { parentCallId, call, result } of nestedExchangesOf(turn.messages))
      calls.set(call.id, {
        turnId: turn.turnId,
        origin: 'nested',
        parentToolCallId: parentCallId,
        tool: call.name,
        args: call.arguments,
        result,
      });
  }
  return calls;
}

/**
 * The signed receipt a GPU result names, or why it cannot be read. Its HMAC key stays with the application, so the
 * signature cannot be checked here.
 */
function receiptOf(artifacts, ref) {
  if (!ref?.uri) return null;
  let signed;
  try {
    signed = artifacts.readValue(ref.uri, ref.expectedHash);
  } catch (error) {
    if (!(error instanceof Rejection)) throw error;
    return { uri: ref.uri, unreadable: error.reason };
  }
  const body = ReceiptBodySchema.safeParse(jsonOrNull(signed?.body ?? ''));
  if (!body.success) return { uri: ref.uri, unreadable: 'not-a-receipt' };
  return { uri: ref.uri, sha256: ref.expectedHash, signature: 'not-verified-offline', body: body.data };
}

/** Everything recorded about one call. A stored full result replaces the preview the journal kept. */
export function describeCall(record, calls, envelopes, toolCallId) {
  const call = calls.get(toolCallId);
  const envelope = envelopes.get(toolCallId);
  if (!call && !envelope) return null;
  const details = envelope?.details ?? call?.result?.details ?? {};
  const text = textOf(envelope?.content ?? call?.result?.content);
  const receipt = receiptOf(record.artifacts, details.receipt);
  const provenance = details.gpuProvenance ?? {};
  return {
    toolCallId,
    origin: call?.origin ?? 'delegated',
    parentToolCallId: call?.parentToolCallId ?? null,
    turnId: call?.turnId ?? receipt?.body?.turnId ?? null,
    tool: call?.tool ?? envelope.source.toolName,
    arguments: call?.args ?? details.invocation?.args ?? receipt?.body?.args ?? null,
    isError: call?.result?.isError ?? null,
    result: text,
    resultArtifact: envelope?.uri ?? null,
    receipt,
    gpu: details.operation
      ? {
          operation: details.operation,
          traceId: jsonOrNull(text)?.result?.meta?.trace_id ?? null,
          captureSha256: provenance.captureSha256 ?? null,
          captureFileName: provenance.captureFileName ?? null,
          replayBackend: provenance.replayBackend ?? null,
          replayDeviceId: provenance.replayDeviceId ?? null,
          definitionsFingerprint: provenance.definitionsFingerprint ?? receipt?.body?.definitionsFingerprint ?? null,
          startedAt: details.invocation?.startedAt ?? receipt?.body?.startedAt ?? null,
          completedAt: details.invocation?.completedAt ?? receipt?.body?.completedAt ?? null,
        }
      : null,
  };
}

const ofType = (records, type) => records.filter(({ entry }) => entry.recordType === type).map(({ record }) => record);
const items = (records, single, set) => [
  ...ofType(records, single),
  ...ofType(records, set).flatMap((record) => record.items),
];

/** One artifact an evidence record rests on, resolved to the call that wrote it, or the reason it does not resolve. */
function linkArtifact(record, calls, envelopes, ref) {
  try {
    record.artifacts.read(ref.uri, ref.expectedHash);
    const value = record.artifacts.readValue(ref.uri);
    const toolCallId = value?.source?.toolCallId ?? jsonOrNull(value?.body ?? '')?.toolCallId;
    const call = toolCallId ? describeCall(record, calls, envelopes, toolCallId) : null;
    return call ? { uri: ref.uri, status: 'linked', call } : { uri: ref.uri, status: 'call-not-found' };
  } catch (error) {
    if (!(error instanceof Rejection)) throw error;
    return { uri: ref.uri, status: error.reason };
  }
}

/** The text of the last assistant message of the visible conversation that has any. */
export function finalAnswerOf(turns) {
  const answers = turns.flatMap((turn) => turn.messages).filter((message) => message.role === 'assistant');
  return (
    answers
      .map((message) => textOf(message.content))
      .filter(Boolean)
      .at(-1) ?? ''
  );
}

export function traceSession(record) {
  const calls = journalCalls(record.turns);
  const envelopes = record.artifacts.envelopes();
  const worlds = new Map(ofType(record.records, 'WorldState').map((world) => [world.worldStateId, world]));
  const experiments = ofType(record.records, 'ExperimentRecord');
  const evidence = new Map(
    items(record.records, 'EvidenceRecord', 'EvidencePack').map((item) => [
      item.evidenceId,
      {
        evidenceId: item.evidenceId,
        mission: item.mission,
        summary: item.summary,
        source: item.source,
        replay: worlds.get(item.worldStateId)?.replay ?? null,
        artifacts: item.artifactRefs.map((ref) => linkArtifact(record, calls, envelopes, ref)),
      },
    ]),
  );
  const claims = items(record.records, 'ClaimRecord', 'ClaimSet').map((claim) => ({
    claim,
    evidence: (claim.evidenceIds ?? []).map((id) => evidence.get(id) ?? { evidenceId: id, missing: true }),
    experiment: experiments.find((experiment) => experiment.experimentId === claim.experimentId) ?? null,
  }));
  const allCalls = [...new Set([...calls.keys(), ...envelopes.keys()])].map((id) =>
    describeCall(record, calls, envelopes, id),
  );
  const gpuCalls = allCalls.filter((call) => call.gpu);
  const distinct = (values) => [...new Set(values.filter(Boolean))].sort();
  return {
    sessionId: record.session.sessionId,
    environment: {
      appVersions: distinct(record.turns.map((turn) => turn.appVersion)),
      missions: distinct(record.turns.map((turn) => turn.agentId)),
      models: distinct([
        ...record.turns.map(
          (turn) => `${turn.executionIdentity.providerId}/${turn.executionIdentity.effectiveModelId}`,
        ),
        ...record.ledger.map((line) => `${line.providerId}/${line.modelId}`),
      ]),
      definitionsFingerprints: distinct(gpuCalls.map((call) => call.gpu.definitionsFingerprint)),
      captures: [
        ...new Map(
          gpuCalls
            .filter((call) => call.gpu.captureSha256)
            .map((call) => [
              call.gpu.captureSha256,
              { sha256: call.gpu.captureSha256, fileName: call.gpu.captureFileName },
            ]),
        ).values(),
      ],
    },
    report: ofType(record.records, 'InvestigationReport').at(-1) ?? null,
    finalAnswer: finalAnswerOf(record.visibleTurns),
    claims,
    evidence: [...evidence.values()],
    experiments,
    calls: allCalls,
  };
}
