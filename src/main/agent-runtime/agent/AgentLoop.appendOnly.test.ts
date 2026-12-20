import { expect, it } from 'vitest';
import { createFailClosedProviderContracts } from '@shared/provider-catalog/providerContracts';
import { EventStream } from '../core/EventStream';
import { createTestRequestPlan } from '../../testing/createTestRequestPlan';
import { createContinuationArtifact } from '../reasoning/ContinuationArtifacts';
import { toAnthropicMessages } from '../providers/AnthropicProvider';
import { agentLoop, type AgentContext } from './AgentLoop';
import type { AssistantMessage, AssistantMessageEvent, Context, Model, ToolResultMessage } from '../core/types';
import type { ProviderStrategy } from '../core/ProviderRegistry';
import type { ProviderContractBundle } from '@shared/provider-catalog/modelManifestSchema';

const model: Model = {
  id: 'claude-test',
  name: 'Claude test',
  provider: 'anthropic',
  api: 'anthropic-messages',
  contextWindow: 200_000,
  maxTokens: 8_000,
  reasoning: true,
  vision: false,
};

const fallback = createFailClosedProviderContracts('AnthropicMessages');
const contracts: ProviderContractBundle = {
  ...fallback,
  protocolDialect: 'AnthropicMessages',
  protocolVersion: 'test-protocol',
  compatibilityGroup: 'anthropic-messages-family',
  reasoning: {
    semantic: 'raw',
    source: 'test-contract',
    displayLabel: 'Raw reasoning',
    carrier: 'signed-content-block',
    artifactFormat: 'anthropic-thinking-block',
    artifactVersion: 'v1',
    compatibilityGroup: 'anthropic-messages-family',
    continuation: 'exact-execution',
  },
  toolLoop: {
    artifactPolicy: 'preserve-exact',
    artifactScope: 'tool-call-turn',
    ordering: 'strict-block-order',
    modelSwitch: 'pin-until-terminal',
  },
};
const requestPlan = createTestRequestPlan({
  providerId: model.provider,
  adapterId: 'anthropic-messages',
  catalogRevision: 'c',
  routeRevision: 'r',
  selectedModelId: model.id,
  effectiveModelId: model.id,
  appliedBindingIds: [],
  route: { protocol: 'AnthropicMessages', baseUrl: 'https://example.test', source: 'catalog', contracts },
  contracts,
  headers: {},
  bodyPatch: {},
  contextBudgetTokens: 200_000,
  contextMode: 'normal',
  contextWindowTokens: 200_000,
  activeTierId: 'default',
  fastMode: false,
  reasoningWire: {
    selection: 'off',
    control: { kind: 'none', supportsOff: true, levels: [], defaultSelection: 'off', wireProfile: { kind: 'none' } },
  },
});

/** A reply that thinks before it acts: a signed thinking block, then a tool call or a final text. */
function reply(step: number, toolCall: boolean): EventStream<AssistantMessageEvent, AssistantMessage> {
  const message: AssistantMessage = {
    role: 'assistant',
    model: model.id,
    provider: model.provider,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    timestamp: step,
    content: [
      {
        type: 'thinking',
        text: `reasoning ${step}`,
        kind: 'raw',
        source: 'anthropic-thinking',
        visibility: 'raw-collapsed',
        continuation: createContinuationArtifact(requestPlan, { type: 'thinking', signature: `sig-${step}` }),
      },
      toolCall
        ? { type: 'toolCall', id: `call-${step}`, name: 'read_file', arguments: { path: `f${step}` } }
        : { type: 'text', text: 'done' },
    ],
    stopReason: toolCall ? 'toolUse' : 'stop',
  };
  const stream = new EventStream<AssistantMessageEvent, AssistantMessage>();
  void Promise.resolve().then(() => {
    stream.push({ type: 'done', reason: message.stopReason, message });
    stream.complete(message);
  });
  return stream;
}

it('sends every Anthropic request as the previous request plus its reply, tails and thinking in place', async () => {
  const requests: Context[] = [];
  let terminalChecks = 0;
  const provider: ProviderStrategy = {
    api: model.api,
    stream: (_model, context) => {
      requests.push(structuredClone(context));
      return reply(requests.length, requests.length !== 3 && requests.length !== 5);
    },
  };
  const context: AgentContext = {
    systemPrompt: 'Investigate.',
    systemPromptSegments: [
      {
        id: 'core',
        kind: 'core-contract',
        scope: 'builtin',
        sourcePath: 'core',
        sourceHash: 'core',
        precedence: 0,
        content: 'Investigate.',
        stability: 'stable',
        tokenEstimate: 1,
      },
    ],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Find the cause.' }], timestamp: 0 }],
    tools: [{ name: 'read_file', description: 'Read a file.', parameters: { type: 'object', properties: {} } }],
  };
  const executor = {
    async execute(call: { id: string; name: string }): Promise<ToolResultMessage> {
      return {
        role: 'toolResult',
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: 'text', text: `contents of ${call.id}` }],
        isError: false,
        timestamp: 0,
      };
    },
  };
  const { stream } = agentLoop(
    [],
    context,
    {
      model,
      convertToLlm: (messages) => messages as never,
      streamOptions: { requestPlan },
      maxTurns: 6,
      resolvePermissionState: () => ({ mode: 'auto-review', revision: 3 }) as never,
      // The first terminal answer is sent back once, as a runtime continuation.
      beforeTerminalResponse: async () => (terminalChecks++ === 0 ? 'Approved check is still open.' : undefined),
      // Host status rides in the request tail on the first request and when it changes.
      resolveRequestStatus: async () =>
        requests.length === 0 || requests.length === 2
          ? `<runtime_execution_status>\nTasks in progress: ${requests.length}.\n</runtime_execution_status>`
          : undefined,
    },
    provider,
    executor,
  );
  for await (const _event of stream) {
    /* drain */
  }

  expect(requests.length).toBeGreaterThanOrEqual(5);
  const bodies = requests.map((request) => toAnthropicMessages(request, requestPlan).messages);
  for (let index = 1; index < bodies.length; index += 1) {
    const previous = bodies[index - 1];
    expect(bodies[index].slice(0, previous.length)).toEqual(previous);
  }
  const wire = JSON.stringify(bodies.at(-1));
  // Thinking from the tool loop is replayed, and every tail sent this turn is still where it was sent.
  expect(wire).toContain('"signature":"sig-1"');
  expect(wire).toContain('Tasks in progress: 0.');
  expect(wire).toContain('Tasks in progress: 2.');
  expect(wire).toContain('Approved check is still open.');
  expect(wire.match(/Tasks in progress: 0\./g)).toHaveLength(1);
});
