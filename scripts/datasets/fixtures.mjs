/** Small synthetic sessions for the dataset tests, stored the way the application stores one. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CAPTURE_SHA = 'c'.repeat(64);
export const FINGERPRINT = 'f'.repeat(64);
// Assembled so the repository's secret scan does not read the fixture as a real key.
export const FAKE_KEY = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2'].join('-');
export const PRIVATE_TEXT = [
  '/home/janedoe/captures/frame.rdc',
  String.raw`C:\Users\Jane Doe\My Project\notes file.txt`,
  'jane.doe@example.com',
  '10.20.30.40',
  `https://jane:${'hunter2'}@api.internal.example.com/v1`,
  'buildbox.corp',
  `api_key=${FAKE_KEY}`,
].join(' and ');

const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  fs.writeFileSync(file, text);
  return sha(text);
}

const call = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
const assistant = (...content) => ({ role: 'assistant', content, timestamp: 1 });
const text = (value) => ({ type: 'text', text: value });
const toolResult = (id, name, value, details, extra = {}) => ({
  role: 'toolResult',
  toolCallId: id,
  toolName: name,
  isError: false,
  content: [text(value)],
  details,
  timestamp: 2,
  ...extra,
});

const gpuDetails = (operation, extra = {}) => ({
  operation,
  gpuProvenance: {
    definitionsFingerprint: FINGERPRINT,
    replayBackend: 'local',
    captureSha256: CAPTURE_SHA,
    captureFileName: 'frame.rdc',
  },
  invocation: { args: { event_id: 11 }, startedAt: 10, completedAt: 20 },
  ...extra,
});
const gpuText = (traceId, note) =>
  JSON.stringify({ result: { meta: { trace_id: traceId }, data: { pipeline_state: { api: 'Vulkan' }, note } } });

function writeArtifacts(dir, note) {
  const outputs = path.join(dir, 'session-artifacts', 'tool-outputs');
  const body = JSON.stringify({
    operation: 'pipeline.get_state',
    definitionsFingerprint: FINGERPRINT,
    toolCallId: 'c1',
    turnId: 'turn_1',
    args: { event_id: 11 },
    resultHash: 'r'.repeat(64),
    startedAt: 10,
    completedAt: 20,
  });
  const receipt = {
    uri: 'session://tool-outputs/gpu-receipt-1.json',
    expectedHash: `sha256:${write(path.join(outputs, 'gpu-receipt-1.json'), { body, signature: 'a'.repeat(64) })}`,
  };
  const envelope = JSON.stringify({
    owner: 'owner',
    source: { toolName: 'gpu', toolCallId: 's1/1' },
    hash: 'b'.repeat(64),
    size: 1,
    mime: 'application/json',
    content: [text(gpuText('trace-nested', note))],
    details: gpuDetails('texture.get_pixel'),
  });
  const nested = {
    uri: 'session://tool-outputs/nested.json',
    expectedHash: write(path.join(outputs, 'nested.json'), { encoding: 'json-chunks', chunks: [envelope] }),
  };
  return { receipt, nested };
}

function writeInvestigation(dir, records) {
  const root = path.join(dir, 'session-artifacts', 'investigation');
  const artifacts = records.map(([artifactId, kind, recordType, record], index) => ({
    artifactId,
    kind,
    recordType,
    status: 'ready',
    contentUri: `session://investigation/records/${artifactId}.json`,
    manifestUri: `session://investigation/manifests/${artifactId}.json`,
    contentHash: `sha256:${write(path.join(root, 'records', `${artifactId}.json`), record)}`,
    createdAt: `2026-01-01T00:00:0${index}.000Z`,
    recordKey: artifactId,
  }));
  write(path.join(root, 'index.json'), { artifacts });
}

function investigationOf({ receipt, nested }, statement) {
  const evidence = (evidenceId, ref, summary) => ({
    evidenceId,
    mission: 'debugger',
    observationKind: 'other',
    summary,
    epistemicStatus: 'observed',
    worldStateId: 'ws1',
    source: { kind: 'tool', name: 'pipeline.get_state', parameterFingerprint: 'p' },
    artifactRefs: [ref],
    strength: 'strong',
    stale: false,
  });
  const world = {
    worldStateId: 'ws1',
    kind: 'baseline',
    captureRef: 'frame.rdc',
    replay: { adapter: 'llvmpipe', driver: '1', device: 'cpu' },
    shaderReplacement: null,
    patchStack: [],
    focus: {},
    benchmark: { status: 'not_measured', reason: 'not needed' },
    validity: 'valid',
  };
  return [
    ['w1', 'world_state', 'WorldState', world],
    ['e1', 'evidence', 'EvidenceRecord', evidence('ev1', receipt, 'the draw has blending off')],
    ['e2', 'evidence', 'EvidenceRecord', evidence('ev2', nested, 'the pixel is opaque')],
    [
      'c1',
      'claim',
      'ClaimRecord',
      {
        claimId: 'cl1',
        claimKind: 'causal_conclusion',
        statement,
        epistemic: 'inferred',
        confidence: 'strong',
        verification: 'replay_counterfactual',
        worldStateId: 'ws1',
        experimentId: 'exp1',
        declaresCounterfactual: true,
        evidenceIds: ['ev1', 'ev2'],
        scope: { eventId: '11', api: 'Vulkan' },
      },
    ],
    [
      'r1',
      'report',
      'InvestigationReport',
      {
        title: 'Blending is off',
        mission: 'debugger',
        summary: 'done',
        claimIds: ['cl1'],
        evidenceIds: ['ev1', 'ev2'],
        experimentIds: [],
      },
    ],
  ];
}

export const DEFAULT_TASK = 'Find the draw that makes the glass opaque.';
export const DEFAULT_STATEMENT = 'Event 11 draws the glass with blending disabled.';

export function writeSession(
  root,
  id,
  {
    task = DEFAULT_TASK,
    statement = DEFAULT_STATEMENT,
    note = 'ok',
    verified = true,
    createdAt = 1,
    image,
    model = 'model-1',
    followUp = false,
  } = {},
) {
  const dir = path.join(root, 'proj_1', id);
  write(path.join(dir, 'session.json'), {
    sessionId: id,
    projectId: 'proj_1',
    title: 't',
    goal: 'g',
    sessionPath: dir,
    createdAt,
    updatedAt: createdAt,
  });
  const refs = writeArtifacts(dir, note);
  const messages = [
    { role: 'user', content: image ? [text(task), image] : task, timestamp: 0 },
    assistant(
      { type: 'thinking', thinking: 'private reasoning' },
      call('c1', 'gpu', { operation: 'pipeline.get_state', args: { event_id: 11 } }),
      call('s1', 'tool_script', { code: 'return 1' }),
    ),
    toolResult('c1', 'gpu', gpuText('trace-root', note), gpuDetails('pipeline.get_state', { receipt: refs.receipt })),
    toolResult('s1', 'tool_script', `script done ${note}`, undefined, {
      nestedExchanges: [
        {
          call: call('s1/1', 'gpu', { operation: 'texture.get_pixel', args: { x: 1 } }),
          result: toolResult('s1/1', 'gpu', 'preview', gpuDetails('texture.get_pixel')),
        },
      ],
    }),
    assistant(call('w1', 'investigation_write', { kind: 'report' })),
    toolResult('w1', 'investigation_write', 'r1', { ok: true, manifest: { artifactId: 'r1', kind: 'report' } }),
    assistant(call('c2', 'turn_complete', { disposition: 'completed' })),
    toolResult('c2', 'turn_complete', 'accepted', { disposition: verified ? 'completed' : 'blocked' }),
    assistant(text(`${statement} Q1: 11`)),
  ];
  const turnEntry = (turnId, agentId, turnMessages) => ({
    turnId,
    userMessageId: `u_${turnId}`,
    assistantMessageId: `a_${turnId}`,
    branchId: 'root',
    agentId,
    executionIdentity: { fingerprint: 'x', providerId: 'acme', effectiveModelId: model },
    controls: { reasoningLevel: 'off', maxContextMode: false, fastModel: false },
    status: 'complete',
    messages: turnMessages,
    createdAt,
    completedAt: createdAt + 1,
    appVersion: '1.2.3',
  });
  const turns = [turnEntry('turn_1', 'gpu-debugger', messages)];
  if (followUp)
    turns.push(
      turnEntry('turn_2', 'general', [
        { role: 'user', content: 'Thanks.', timestamp: 3 },
        assistant(call('c3', 'turn_complete', { disposition: 'completed' })),
        toolResult('c3', 'turn_complete', 'accepted', { disposition: 'completed' }),
      ]),
    );
  write(path.join(dir, 'session-context.jsonl'), turns.map((turn) => `${JSON.stringify(turn)}\n`).join(''));
  write(
    path.join(dir, 'usage-ledger.jsonl'),
    `${JSON.stringify({
      at: 1,
      scope: 'turn',
      runId: null,
      turnId: 'turn_1',
      scopeId: 'turn_1',
      agentId: 'gpu-debugger',
      providerId: 'acme',
      modelId: model,
      inputTokens: 100,
      outputTokens: 20,
      promptBudgetTokens: null,
      breakdown: null,
      tools: ['gpu'],
      request: null,
    })}\n`,
  );
  writeInvestigation(dir, investigationOf(refs, statement));
  return dir;
}

/** Request snapshots as far as the export reads them: the tool definitions each turn was sent. */
export function writeSnapshots(
  root,
  sessionIds,
  names = ['gpu', 'investigation_write', 'tool_script', 'turn_complete'],
) {
  const dir = path.join(root, 'llm-calls');
  for (const sessionId of sessionIds) {
    const scope = path.join(dir, sessionId);
    const ref = (value) => {
      const hash = sha(JSON.stringify(value));
      write(path.join(scope, '.blobs', `${hash}.json`), JSON.stringify(value));
      return hash;
    };
    write(path.join(scope, 'turn_1', '001-call.json'), {
      id: '001-call',
      createdAt: '2026-01-01T00:00:00.000Z',
      sessionId,
      turnId: 'turn_1',
      callIndex: 1,
      promptPlan: { segments: ref([]), systemPrompt: ref('') },
      messages: [],
      tools: ref(names.map((name) => ({ name, description: name, parameters: { type: 'object' } }))),
      requestPlan: ref({}),
      controls: ref({}),
    });
  }
  return dir;
}
