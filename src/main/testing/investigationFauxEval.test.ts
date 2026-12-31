import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { EventStream } from '../agent-runtime/core/EventStream';
import { agentLoop } from '../agent-runtime/agent/AgentLoop';
import { createGpuTool } from '../agent-runtime/orchestration/GpuTool';
import { artifactizeToolResult } from '../agent-runtime/tools/ToolResultArtifactizer';
import { createInvestigationTools } from '../investigation/InvestigationTools';
import { clearGpuContextLeases, setGpuRuntimeContextForSession } from '../gpu-tool/GpuRuntimeContextRegistry';
import { freezeGpuTurnBinding } from '../gpu-tool/GpuTurnBindings';
import { applyTerminalAppend, prepareTerminalAppend } from '../sessions/store/ConversationTerminalAppend';
import { toolResultMessage } from '../runtime/toolFailure';
import { createInvestigationHarness, sampleReportContract } from './investigationTestFixtures';
import { createTestRequestPlan } from './createTestRequestPlan';
import type { AgentTool } from '../agent-runtime/agent/AgentTool';
import type { ProviderStrategy } from '../agent-runtime/core/ProviderRegistry';
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Message,
  Model,
  ToolResultMessage,
} from '../agent-runtime/core/types';
import type { SessionContextTurnEntry } from '../agent-runtime/context/SessionContextJournal';
import type { ClaimRecord } from '@shared/types/renderdocInvestigation';
import type { ConversationMessage } from '@shared/types/conversation';

vi.mock('electron', () => ({
  app: { getPath: () => process.env.TEMP ?? process.cwd(), getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false },
}));
const native = vi.hoisted(() => ({ executeCLI: vi.fn() }));
vi.mock('../gpu-tool/GpuCliInvokerService', () => ({ gpuCliInvokerService: native }));
// The harness keeps its own session store; this replay has no signed experiment receipts.
vi.mock('../gpu-tool/GpuExecutionReceipts', async (original) => ({
  ...(await original<typeof import('../gpu-tool/GpuExecutionReceipts')>()),
  gpuExecutionReceipts: { listEach: () => [] },
}));

/**
 * Faux-provider eval (`node scripts/eval-investigation.mjs --faux`). For every suite with a recorded native replay
 * (`faux.replay`, served where the GPU Tool CLI would answer) one turn runs through the agent loop with a scripted
 * provider: the product's `gpu` tool queries the replay, tool results are artifactized and pinned as session
 * evidence, the investigation tools record what the suite's script writes, and the turn commits through the terminal
 * append that writes conversation.jsonl and session-context.jsonl. A scripted model derives its answers only from the
 * tool results it receives. With GPU_EVAL_FAUX_OUT set, each session directory is copied there under its suite id for
 * the eval script to grade; a real-model session is graded by the same script.
 */

interface FauxSuite {
  id: string;
  prompt: Record<string, string>;
  faux: { replay: Record<string, Record<string, unknown>> };
}

const readSuite = (id: string) =>
  JSON.parse(fs.readFileSync(path.join(process.cwd(), 'scripts/evals', `${id}.json`), 'utf8')) as FauxSuite;

const catalog = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), 'scripts/fidelity/gpu-tool-guide-catalog.json'), 'utf8'),
) as { tools: Array<Record<string, unknown>> };

/** The catalog definitions of the operations the recorded replay answers, as the GPU Tool CLI lists them. */
const definitionsOf = (suite: FauxSuite) =>
  catalog.tools.filter((tool) => typeof tool.name === 'string' && tool.name in suite.faux.replay);

const SESSION_ID = 'eval-faux-session';
const PROJECT_ID = 'eval-faux-project';
const MODEL: Model = {
  id: 'faux-model',
  name: 'Faux model',
  provider: 'faux',
  api: 'faux',
  contextWindow: 128_000,
  maxTokens: 4_096,
  reasoning: false,
  vision: false,
};
const REQUEST_PLAN = createTestRequestPlan({
  providerId: MODEL.provider,
  adapterId: 'openai-compatible',
  catalogRevision: 'eval-faux',
  routeRevision: 'eval-faux',
  selectedModelId: MODEL.id,
  effectiveModelId: MODEL.id,
  appliedBindingIds: [],
  route: { protocol: 'OpenAICompatibleChatCompletions', baseUrl: 'https://faux.invalid', source: 'catalog' },
  headers: {},
  bodyPatch: {},
  contextBudgetTokens: MODEL.contextWindow,
  contextMode: 'normal',
  contextWindowTokens: MODEL.contextWindow,
  activeTierId: 'default',
  fastMode: false,
  reasoningWire: {
    selection: 'off',
    control: { kind: 'none', supportsOff: true, levels: [], defaultSelection: 'off', wireProfile: { kind: 'none' } },
  },
});
const CLI_SETTINGS = {
  enabled: true,
  command: 'faux-gpu-tool',
  argsPrefix: [],
  workingDirectory: '',
  env: {},
  noProgressTimeoutMs: 300_000,
};

afterEach(clearGpuContextLeases);

/** The recorded native replay answers each operation; every answer carries the replay's process identity. */
function serveReplay(replay: Record<string, Record<string, unknown>>) {
  native.executeCLI.mockImplementation(async (command: string, args: string[] = []) => {
    const operation = command === 'call' ? args[0]! : command;
    const body = replay[operation];
    if (!body) throw new Error(`faux replay has no answer for ${operation}`);
    return { exitCode: 0, stdout: JSON.stringify(body), stderr: '', duration_ms: 1 };
  });
}

interface ActionNode {
  event_id: number;
  name: string;
  flags: string[];
  num_indices?: number;
  children?: ActionNode[];
}

const flatten = (nodes: ActionNode[]): ActionNode[] => nodes.flatMap((node) => [node, ...flatten(node.children ?? [])]);

/** The evidence URI and hash the artifactizer appends to a pinned tool result. */
function evidenceRef(result: ToolResultMessage): { uri: string; hash: string } {
  const text = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
  const match = /Evidence ref: (\S+)\nhash: (\S+)/.exec(text);
  if (!match) throw new Error(`tool result carries no evidence ref: ${text.slice(0, 200)}`);
  return { uri: match[1]!, hash: match[2]! };
}

const nativeData = (result: ToolResultMessage) =>
  (JSON.parse((result.content[0] as { text: string }).text) as { result: { data: Record<string, unknown> } }).result
    .data;

/** What a scripted model does next: a tool call, or its final answer. */
interface Step {
  name: string;
  args: Record<string, unknown>;
}
type ScriptedModel = (results: ToolResultMessage[]) => Step | string;

const call = (name: string, args: Record<string, unknown>): Step => ({ name, args });
const probe = (operation: string, args: Record<string, unknown>) => call('gpu', { operation, args });

/**
 * vkcube-lavapipe: list the action tree, read the pipeline at the draw it found, record what it observed, and answer
 * from those two results.
 */
const readFrameAndReport: ScriptedModel = (results) => {
  const [tree, pipeline] = results;
  if (!tree) return probe('event.get_action_tree', {});
  const actions = flatten((nativeData(tree).actions ?? []) as ActionNode[]);
  const draw = actions.find((node) => node.flags.includes('Drawcall'))!;
  const present = actions.find((node) => node.flags.includes('Present'))!;
  if (!pipeline) return probe('pipeline.get_state', { event_id: draw.event_id });
  const state = nativeData(pipeline).pipeline_state as {
    output_targets: Array<{ format: string; width: number; height: number }>;
    shaders: Array<{ stage: string; bound: boolean }>;
  };
  const target = state.output_targets[0]!;
  const stages = state.shaders.filter((shader) => shader.bound).map((shader) => shader.stage);
  const worldStateId = 'ws-replay';
  const observed = (claimId: string, statement: string, evidenceId: string): ClaimRecord => ({
    claimId,
    claimKind: 'observed_fact',
    statement,
    epistemic: 'observed',
    confidence: 'exact',
    verification: 'observed',
    worldStateId,
    experimentId: null,
    declaresCounterfactual: false,
    scope: { capture: 'vkcube_lavapipe', eventId: String(draw.event_id) },
    projectionKind: null,
    compactProvenance: null,
    evidenceIds: [evidenceId],
  });
  const treeClaim = observed(
    'claim-tree',
    `Event ${draw.event_id} is the only draw (${draw.num_indices} vertices); event ${present.event_id} presents; ${actions.length} actions.`,
    'ev-tree',
  );
  const pipelineClaim = observed(
    'claim-pipeline',
    `The draw writes ${target.format} ${target.width}x${target.height} with ${stages.join(' and ')} bound.`,
    'ev-pipeline',
  );
  const evidence = (evidenceId: string, ref: { uri: string; hash: string }, summary: string) => ({
    evidenceId,
    mission: 'debugger',
    observationKind: 'other',
    summary,
    epistemicStatus: 'observed',
    worldStateId,
    source: { kind: 'tool', name: 'gpu', parameterFingerprint: evidenceId },
    artifactRefs: [{ uri: ref.uri, expectedHash: ref.hash }],
    claimIds: [],
    strength: 'strong',
    stale: false,
  });
  const write = (kind: string, record: unknown) =>
    call('investigation_write', { kind, mission: 'debugger', title: kind, summary: kind, record, status: 'draft' });
  const writes = [
    () =>
      write('world_state', {
        worldStateId,
        kind: 'baseline',
        captureRef: 'vkcube_lavapipe.rdc',
        replay: { adapter: 'vk', driver: 'lavapipe', device: 'local' },
        shaderReplacement: null,
        patchStack: [],
        focus: { event: String(draw.event_id) },
        benchmark: {
          warmup: 0,
          resolution: `${target.width}x${target.height}`,
          vsync: false,
          samplingProtocol: 'none',
        },
        validity: 'valid',
      }),
    () => write('evidence', evidence('ev-tree', evidenceRef(tree), 'Action tree of the frame')),
    () => write('evidence', evidence('ev-pipeline', evidenceRef(pipeline), `Pipeline state at ${draw.event_id}`)),
    () => write('claim', treeClaim),
    () => write('claim', pipelineClaim),
    () =>
      write('report', {
        title: 'Frame structure',
        mission: 'debugger',
        summary: 'Answers read from the replay',
        claimIds: [treeClaim.claimId, pipelineClaim.claimId],
        evidenceIds: ['ev-tree', 'ev-pipeline'],
        experimentIds: [],
        // investigation_write answers `<artifactId>\t<kind>\t...`; the report links the two Claims it cites.
        reportContract: sampleReportContract(
          results.slice(5, 7).map((result) => (result.content[0] as { text: string }).text.split('\t')[0]!),
        ),
      }),
  ];
  const next = writes[results.length - 2];
  if (next) return next();
  const stageNames = stages.map((stage) => ({ Vertex: 'vertex', Pixel: 'pixel' })[stage] ?? stage).join(' and ');
  return [
    'Answers from the replay:',
    `Q1: ${draw.event_id}`,
    `Q2: ${draw.num_indices}`,
    `Q3: ${target.format}, ${target.width}x${target.height}`,
    `Q4: ${actions.length}`,
    `Q5: ${present.event_id}`,
    `Q6: ${stageNames}`,
  ].join('\n');
};

interface RenderGraph {
  passes: Array<{ index: number; name: string; kind: string; begin_event_id: number; end_event_id: number }>;
  edges: Array<{ from: number; to: number; resource_id: string }>;
  inputs_from_before_frame: Array<{ resource_id: string }>;
  unread_outputs: Array<{ pass_index: number; resource_id: string }>;
  resources: Array<{ resource_id: string; name: string }>;
}

/**
 * multipass-unused-pass: the pass whose output nothing reads, in this frame or as the next frame's history, then the
 * draw inside its event range.
 */
const findUnusedPass: ScriptedModel = ([graphResult, drawResult]) => {
  if (!graphResult) return probe('graph.get_render_graph', {});
  const graph = nativeData(graphResult) as unknown as RenderGraph;
  const history = new Set(graph.inputs_from_before_frame.map((input) => input.resource_id));
  const unread = graph.unread_outputs.find(
    (output) => !history.has(output.resource_id) && graph.passes[output.pass_index]!.kind === 'graphics',
  )!;
  const pass = graph.passes[unread.pass_index]!;
  if (!drawResult)
    return probe('event.search_actions', {
      query: { flags_include: ['Drawcall'], event_id_min: pass.begin_event_id, event_id_max: pass.end_event_id },
    });
  const nameOf = (id: string) => graph.resources.find((resource) => resource.resource_id === id)!.name;
  const { matches } = nativeData(drawResult) as { matches: Array<{ event_id: number }> };
  return [
    `Q1: ${pass.name}`,
    `Q2: ${matches[0]!.event_id}`,
    `Q3: ${nameOf(unread.resource_id)}`,
    `Q4: ${nameOf(graph.edges.find((edge) => edge.to === pass.index)!.resource_id)}`,
  ].join('\n');
};

const FAUX_RUNS = [
  { suite: 'vkcube-lavapipe', model: readFrameAndReport, investigationWrites: 6 },
  { suite: 'multipass-unused-pass', model: findUnusedPass, investigationWrites: 0 },
];

function scriptedProvider(model: ScriptedModel): ProviderStrategy {
  return {
    api: MODEL.api,
    stream: (_model, context: Context) => {
      const results = context.messages.filter((message): message is ToolResultMessage => message.role === 'toolResult');
      const step = model(results);
      const toolUse = typeof step !== 'string';
      const message: AssistantMessage = {
        role: 'assistant',
        content: toolUse
          ? [{ type: 'toolCall', id: `call-${results.length + 1}`, name: step.name, arguments: step.args }]
          : [{ type: 'text', text: step }],
        model: MODEL.id,
        provider: MODEL.provider,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        stopReason: toolUse ? 'toolUse' : 'stop',
        timestamp: Date.now(),
      };
      const stream = new EventStream<AssistantMessageEvent, AssistantMessage>();
      queueMicrotask(() => {
        stream.push({ type: 'done', reason: message.stopReason as 'toolUse' | 'stop', message });
        stream.complete(message);
      });
      return stream;
    },
  };
}

it('scripts a model for every suite that records a replay', () => {
  const recorded = fs
    .readdirSync(path.join(process.cwd(), 'scripts/evals'))
    .map((name) => readSuite(path.basename(name, '.json')))
    .filter((suite) => suite.faux)
    .map((suite) => suite.id);
  expect(recorded.sort()).toEqual(FAUX_RUNS.map((run) => run.suite).sort());
});

it.each(FAUX_RUNS)('commits a gradable session for $suite', async ({ suite: suiteId, model, investigationWrites }) => {
  const suite = readSuite(suiteId);
  const harness = createInvestigationHarness('gpu-eval-faux-', { sessionId: SESSION_ID });
  serveReplay(suite.faux.replay);
  const lease = setGpuRuntimeContextForSession(
    SESSION_ID,
    {
      contextId: 'faux-context',
      runtimeOwner: 'faux',
      ownerLeaseId: 'faux-lease',
      backend: 'local',
      replaySessionId: 'faux-replay',
      captureFileId: 'faux-capture',
      updatedAt: 1,
    },
    { projectId: PROJECT_ID },
  )!;
  const toolContext = {
    sessionId: SESSION_ID,
    projectId: PROJECT_ID,
    workspaceRoot: harness.sessionPath,
    projectRootPath: harness.sessionPath,
    turnId: 'turn-1',
    gpuBinding: freezeGpuTurnBinding(CLI_SETTINGS, definitionsOf(suite), lease),
    visionInputMode: 'native' as const,
  };
  const tools: AgentTool[] = [
    createGpuTool(SESSION_ID, PROJECT_ID, {
      access: 'observe',
      operations: 'observe',
      discovery: 'observe',
      actions: ['preview_status'],
    }) as unknown as AgentTool,
    ...createInvestigationTools(SESSION_ID, { service: harness.service }),
  ];
  const user: Message = { role: 'user', content: suite.prompt.en!, timestamp: 1 };
  const loopMessages: Message[] = [user];
  const failures: string[] = [];
  const { stream } = agentLoop(
    [],
    {
      messages: [user],
      systemPrompt: '',
      runtime: { current: { revision: 1, activeTools: tools, activatedDeferredTools: new Set() } },
    },
    {
      model: MODEL,
      maxTurns: 12,
      convertToLlm: (items) => items as Message[],
      streamOptions: { requestPlan: REQUEST_PLAN },
    },
    scriptedProvider(model),
    {
      // The product executor's presentation step: results are artifactized, pinned when the tool keeps evidence.
      execute: async (call) => {
        const tool = tools.find((item) => item.name === call.name)!;
        const executed = await tool.execute(call.id, call.arguments, undefined, undefined, toolContext);
        const result = artifactizeToolResult({
          sessionId: SESSION_ID,
          toolCallId: call.id,
          toolName: call.name,
          result: executed,
          resolver: harness.resolver,
          pinBelowThreshold: tool.spec.presentation?.pinEvidence?.(call.arguments, executed) === true,
        });
        if (result.isError === true) failures.push(`${call.name}: ${JSON.stringify(result.content)}`);
        return toolResultMessage(call, result);
      },
    },
  );
  for await (const event of stream) {
    if (event.type === 'error') throw (event as { error: unknown }).error;
    // The loop's own record of the turn: every assistant step and tool result, in order.
    if (event.type === 'agent_end') loopMessages.push(...event.messages.filter((message) => message.role !== 'user'));
  }
  expect(failures).toEqual([]);
  const final = loopMessages.at(-1) as AssistantMessage;
  expect(final.stopReason).toBe('stop');
  const answer = final.content.map((block) => (block.type === 'text' ? block.text : '')).join('');

  // The turn commits the way a finished turn does: one terminal append writes the assistant message and the
  // model-context entry together.
  const assistant: ConversationMessage = {
    id: 'assistant-1',
    requestId: 'request-1',
    turnId: 'turn-1',
    sessionId: SESSION_ID,
    projectId: PROJECT_ID,
    role: 'assistant',
    agentId: 'debugger',
    content: answer,
    status: 'complete',
    createdAt: 2,
    updatedAt: 3,
  };
  const contextEntry: SessionContextTurnEntry = {
    turnId: 'turn-1',
    userMessageId: 'user-1',
    assistantMessageId: assistant.id,
    branchId: 'root',
    agentId: 'debugger',
    executionIdentity: REQUEST_PLAN.executionIdentity,
    controls: { reasoningLevel: 'off', maxContextMode: false, fastModel: false },
    status: 'complete',
    messages: loopMessages,
    createdAt: 1,
    completedAt: 3,
  };
  const journal = prepareTerminalAppend(
    harness.sessionPath,
    'request-1',
    'turn-1',
    assistant,
    contextEntry,
    true,
    false,
  );
  applyTerminalAppend(harness.sessionPath, journal, true);

  const calls = loopMessages.flatMap((message) =>
    message.role === 'assistant' ? message.content.filter((block) => block.type === 'toolCall') : [],
  );
  expect(calls.map((call) => call.name)).toEqual([
    'gpu',
    'gpu',
    ...Array.from({ length: investigationWrites }, () => 'investigation_write'),
  ]);
  const records = (await harness.service.snapshot(SESSION_ID)).list().map((item) => item.kind);
  if (investigationWrites > 0)
    expect(records).toEqual(expect.arrayContaining(['world_state', 'evidence', 'claim', 'report']));
  const out = process.env.GPU_EVAL_FAUX_OUT;
  if (out) fs.cpSync(harness.sessionPath, path.join(out, suiteId), { recursive: true });
  fs.rmSync(harness.sessionPath, { recursive: true, force: true });
});
