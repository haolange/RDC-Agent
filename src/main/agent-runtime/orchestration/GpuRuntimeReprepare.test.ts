import { expect, it } from 'vitest';
import { createNoneReasoningContract } from '@shared/provider-catalog/providerContracts';
import { buildEffectiveRuntimePlan } from '../EffectiveRuntimePlan';
import { compileFixturePolicy } from '../../testing/policyFixture';
import { freezeGpuTurnBinding, getGpuTurnBinding, gpuBindingFingerprint } from '../../gpu-tool/GpuTurnBindings';
import { resolveGpuToolCapabilities } from '../../gpu-tool/GpuToolCapabilities';
import { prepareGpuRuntimeEpoch } from './GpuRuntimeReprepare';
import type { GpuContextLease } from '../../gpu-tool/GpuRuntimeContextRegistry';

it('rebuilds the next epoch from frozen authority with the PromptPlan unchanged and refuses drift', () => {
  const cli = {
    enabled: true,
    command: 'gpu',
    argsPrefix: [],
    workingDirectory: '',
    env: {},
    noProgressTimeoutMs: 300_000,
  };
  const old = {
    ownerSessionId: 's',
    ownerProjectId: 'p',
    contextId: 'old',
    version: 1,
    captureHash: 'old',
    runtimeContext: { contextId: 'old', replaySessionId: 'old-replay', captureFileId: 'old-file' },
  } as GpuContextLease;
  const lease = {
    ...old,
    contextId: 'new',
    version: 2,
    captureHash: 'new',
    runtimeContext: { contextId: 'new', replaySessionId: 'new-replay', captureFileId: 'new-file' },
  } as GpuContextLease;
  const catalog = [{ name: 'test.run', effects: [] }];
  const previousBinding = freezeGpuTurnBinding(cli, catalog, old);
  const previousPlan = buildEffectiveRuntimePlan({
    agentId: 'general',
    projectId: 'p',
    projectRootPath: null,
    toolAllowlist: ['gpu'],
    gpuCapabilities: resolveGpuToolCapabilities({
      agentId: 'general',
      accessCeiling: 'full',
      delegated: false,
      lease: 'quarantined',
      orchestratorOnly: true,
      captureScope: true,
    }),
    orchestratorOnly: true,
    permissionConstraints: {
      readableRoots: [],
      writableRoots: [],
      allowedCommandPrefixes: [],
      deniedCommandPrefixes: [],
    },
    routeCapability: {
      providerId: 'p',
      modelId: 'm',
      toolCallingMode: 'native-structured',
      reasoningVisibility: 'none',
      reasoningDelivery: 'none',
      reasoningContract: createNoneReasoningContract('test'),
      supportsStreaming: true,
      supportsToolResults: true,
      toolCallingEvidence: 'supported',
      toolCallingUnverified: false,
      visionInputMode: 'disabled',
      structuredOutputMode: 'native',
    },
    requestPlan: { executionIdentity: { fingerprint: 'request' } },
    promptPlan: { systemPrompt: 'frozen prompt' },
    policy: compileFixturePolicy({}),
    gpuBindingFingerprint: gpuBindingFingerprint(previousBinding),
  });
  const args = {
    sessionId: 's',
    projectId: 'p',
    previousPlan,
    previousBinding,
    lease,
    catalog,
  };
  const result = prepareGpuRuntimeEpoch(args);
  expect(result.plan.fingerprint).not.toBe(previousPlan.fingerprint);
  expect(result.plan.gpuCapabilities).toBe(previousPlan.gpuCapabilities);
  expect(Object.isFrozen(result.plan.gpuCapabilities?.actions)).toBe(true);
  expect(result.plan.gpuCapabilities?.operations).toBe('none');
  expect(result.plan.gpuCapabilities?.actions).toEqual(
    expect.arrayContaining(['capture_select', 'capture_restore', 'capture_recover']),
  );
  expect(result.plan.gpuCapabilities?.discovery).toBe('full');
  expect(result.plan.permissionConstraints).toEqual(previousPlan.permissionConstraints);
  expect(result.plan.requestPlanFingerprint).toBe(previousPlan.requestPlanFingerprint);
  expect(result.plan.promptPlanFingerprint).toBe(previousPlan.promptPlanFingerprint);
  expect(getGpuTurnBinding(result.plan)).toEqual(result.binding);
  expect(() => prepareGpuRuntimeEpoch({ ...args, catalog: [{ name: 'changed' }] })).toThrow(
    'GPU_REPREPARE_CATALOG_CHANGED',
  );
  expect(() => prepareGpuRuntimeEpoch({ ...args, previousPlan: { ...previousPlan, fingerprint: 'tampered' } })).toThrow(
    'GPU_REPREPARE_FROZEN_PLAN_CHANGED',
  );
  expect(() =>
    prepareGpuRuntimeEpoch({ ...args, previousBinding: freezeGpuTurnBinding(cli, catalog, lease), lease }),
  ).toThrow('GPU_REPREPARE_FROZEN_PLAN_CHANGED');
  expect(() => prepareGpuRuntimeEpoch({ ...args, lease: old })).toThrow('GPU_REPREPARE_IDENTITY_UNCHANGED');
  expect(() => prepareGpuRuntimeEpoch({ ...args, lease: { ...lease, ownerProjectId: 'other' } })).toThrow(
    'GPU_REPREPARE_OWNER_INVALID',
  );
});
