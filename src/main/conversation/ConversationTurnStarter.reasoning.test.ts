import { beforeEach, expect, it, vi } from 'vitest';
import { planModelRequest } from '../settings/provider-catalog/RequestPlanner';
import { startProfileTurn } from './ConversationTurnStarter';
import type { EffectiveModel } from '@shared/types/providerCapability';

const fixture = vi.hoisted(() => ({
  level: 'high',
  model: null as unknown as EffectiveModel,
  preparedControls: null as unknown,
}));
vi.mock('electron', () => ({ app: { getPath: () => '.', getAppPath: () => '.' }, BrowserWindow: class {} }));
vi.mock('../settings/settings-core/SettingsService', () => ({
  settingsService: {
    revalidateExternalInputs: () => undefined,
    providerConnections: { get: () => undefined, list: () => [] },
  },
}));
vi.mock('../agent-runtime/orchestration/agentRuntimeRoot', () => ({
  agentOrchestrator: { refreshProviderRuntimeCredentials: async () => 'lease' },
}));
vi.mock('../agent-runtime/context/compactionPercent', () => ({ resolveCompactionPercentForProject: () => 80 }));
vi.mock('../settings/provider-catalog/EffectiveModelResolver', () => ({
  resolveEffectiveModel: () => fixture.model,
  planEffectiveModelRequest: ({ controls }: { controls: Parameters<typeof planModelRequest>[0]['controls'] }) => {
    fixture.preparedControls = controls;
    return planModelRequest({ model: fixture.model, controls });
  },
}));
vi.mock('../agent-runtime/capabilities/RouteCapabilityResolver', () => ({
  resolveAgentRouteCapability: () => {
    throw new Error('AFTER_REQUEST_PLAN');
  },
}));
vi.mock('../settings/agent-manifests/effectiveAgentSnapshot', () => ({
  resolveEnabledAgentDefinition: () => ({
    id: 'general',
    reasoningLevel: fixture.level,
    compiledRoute: { providerId: 'provider', modelId: 'model' },
  }),
}));
vi.mock('./ConversationRoutePreflight', () => ({
  resolveConversationAgentId: () => 'general',
  resolveAgentRoutePreflight: () => ({ ok: true, providerId: 'provider', modelId: 'model' }),
}));
vi.mock('./ExecutableRoute', () => ({
  resolveExecutableRoute: async () => ({
    preflight: { ok: true, providerId: 'provider', modelId: 'model' },
    arrival: {},
  }),
}));

const model = {
  providerId: 'provider',
  modelId: 'model',
  label: 'Model',
  aliases: [],
  enabled: true,
  route: { protocol: 'OpenAIResponses', baseUrl: 'https://example.test/v1', source: 'catalog' },
  availability: 'available',
  presencePolicy: 'maintained',
  contextTiers: [
    {
      id: 'default',
      label: 'Default',
      maxTotalTokens: 100_000,
      maxOutputTokens: 10_000,
      activation: { kind: 'implicit' },
      entitlement: 'granted',
    },
  ],
  defaultBudgetTokens: 90_000,
  controls: {
    fast: { state: 'unsupported', fixedValue: false },
    maxContext: { state: 'unsupported', fixedValue: false },
    reasoning: {
      kind: 'levels',
      supportsOff: false,
      levels: ['low', 'high'],
      defaultSelection: 'low',
      wireProfile: { kind: 'openai-responses', on: 'low', levels: { low: 'low', high: 'high' } },
    },
  },
  toolCalling: { state: 'supported' },
  visionInput: { state: 'unsupported' },
  structuredOutput: { state: 'supported' },
  provenance: [],
} satisfies EffectiveModel;

beforeEach(() => {
  fixture.level = 'high';
  fixture.model = model;
  fixture.preparedControls = null;
});
const start = (controls?: { reasoningLevel: 'low'; fastModel: false; maxContextMode: false }) =>
  startProfileTurn({
    requests: { getPreparingRequestByRequestId: () => undefined },
    turns: {} as never,
    output: {} as never,
    context: { projectId: null, session: null } as never,
    requestedProfileId: 'general',
    requestedAgentId: 'general',
    rawMessage: 'inspect',
    pendingAttachments: [],
    preloadSkillIds: [],
    requestTurnControls: controls,
  });

it('passes the Agent default to the actual request planner and rejects silent normalization before execution', async () => {
  await expect(start()).rejects.toThrow('AFTER_REQUEST_PLAN');
  expect(fixture.preparedControls).toMatchObject({ reasoningLevel: 'high' });
  fixture.level = 'xhigh';
  await expect(start()).rejects.toThrow(/CONSTRAINT_REJECTED.*xhigh/);
  expect(fixture.preparedControls).toMatchObject({ reasoningLevel: 'xhigh' });
  await expect(start({ reasoningLevel: 'low', fastModel: false, maxContextMode: false })).rejects.toThrow(
    'AFTER_REQUEST_PLAN',
  );
  expect(fixture.preparedControls).toMatchObject({ reasoningLevel: 'low' });
});
