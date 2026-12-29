import { expect, it } from 'vitest';
import { createNoneReasoningContract } from '@shared/provider-catalog/providerContracts';
import { buildEffectiveRuntimePlan } from '../EffectiveRuntimePlan';
import { compileFixturePolicy } from '../../testing/policyFixture';
import { freezeRdcTurnBinding, getRdcTurnBinding, rdcBindingFingerprint } from '../../rdc/RdcTurnBindings';
import { resolveRdcToolCapabilities } from '../../rdc/RdcToolCapabilities';
import { prepareRdcRuntimeEpoch } from './RdcRuntimeReprepare';
import type { RdcContextLease } from '../../rdc/RdcRuntimeContextRegistry';

it('rebuilds the next epoch from frozen authority with the PromptPlan unchanged and refuses drift', () => {
  const cli = {
    enabled: true,
    command: 'rdc',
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
  } as RdcContextLease;
  const lease = {
    ...old,
    contextId: 'new',
    version: 2,
    captureHash: 'new',
    runtimeContext: { contextId: 'new', replaySessionId: 'new-replay', captureFileId: 'new-file' },
  } as RdcContextLease;
  const catalog = [{ name: 'rd.test', effects: [] }];
  const previousBinding = freezeRdcTurnBinding(cli, catalog, old);
  const previousPlan = buildEffectiveRuntimePlan({
    agentId: 'general',
    projectId: 'p',
    projectRootPath: null,
    toolAllowlist: ['rdc'],
    rdcCapabilities: resolveRdcToolCapabilities({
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
    rdcBindingFingerprint: rdcBindingFingerprint(previousBinding),
  });
  const args = {
    sessionId: 's',
    projectId: 'p',
    previousPlan,
    previousBinding,
    lease,
    catalog,
  };
  const result = prepareRdcRuntimeEpoch(args);
  expect(result.plan.fingerprint).not.toBe(previousPlan.fingerprint);
  expect(result.plan.rdcCapabilities).toBe(previousPlan.rdcCapabilities);
  expect(Object.isFrozen(result.plan.rdcCapabilities?.actions)).toBe(true);
  expect(result.plan.rdcCapabilities?.operations).toBe('none');
  expect(result.plan.rdcCapabilities?.actions).toEqual(
    expect.arrayContaining(['capture_select', 'capture_restore', 'capture_recover']),
  );
  expect(result.plan.rdcCapabilities?.discovery).toBe('full');
  expect(result.plan.permissionConstraints).toEqual(previousPlan.permissionConstraints);
  expect(result.plan.requestPlanFingerprint).toBe(previousPlan.requestPlanFingerprint);
  expect(result.plan.promptPlanFingerprint).toBe(previousPlan.promptPlanFingerprint);
  expect(getRdcTurnBinding(result.plan)).toEqual(result.binding);
  expect(() => prepareRdcRuntimeEpoch({ ...args, catalog: [{ name: 'changed' }] })).toThrow(
    'RDC_REPREPARE_CATALOG_CHANGED',
  );
  expect(() => prepareRdcRuntimeEpoch({ ...args, previousPlan: { ...previousPlan, fingerprint: 'tampered' } })).toThrow(
    'RDC_REPREPARE_FROZEN_PLAN_CHANGED',
  );
  expect(() =>
    prepareRdcRuntimeEpoch({ ...args, previousBinding: freezeRdcTurnBinding(cli, catalog, lease), lease }),
  ).toThrow('RDC_REPREPARE_FROZEN_PLAN_CHANGED');
  expect(() => prepareRdcRuntimeEpoch({ ...args, lease: old })).toThrow('RDC_REPREPARE_IDENTITY_UNCHANGED');
  expect(() => prepareRdcRuntimeEpoch({ ...args, lease: { ...lease, ownerProjectId: 'other' } })).toThrow(
    'RDC_REPREPARE_OWNER_INVALID',
  );
});
