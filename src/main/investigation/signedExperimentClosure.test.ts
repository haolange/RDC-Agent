import { describe, expect, it } from 'vitest';
import { GpuExecutionReceipts } from '../gpu-tool/GpuExecutionReceipts';
import { grantDelegatedArtifactAccess, grantDelegatedOutput } from '../sessions/artifacts/DelegatedArtifactAccess';
import { seedExecutionEvidence } from '../testing/investigationExecutionFixtures';
import {
  baselineWorld,
  createInvestigationHarness,
  evidenceOf,
  hypothesisClaim,
  recordedExperiment,
  writeDraft,
} from '../testing/investigationTestFixtures';
import { openSignedExperiments } from './signedExperimentClosure';

async function designedRun() {
  const harness = createInvestigationHarness();
  const { resolver, service, sessionId } = harness;
  await writeDraft(service, 'world_state', baselineWorld('run-base'));
  await writeDraft(service, 'claim', hypothesisClaim('run-base'));
  const {
    variantWorldStateId: _variant,
    restoredWorldStateId: _restored,
    ...plan
  } = recordedExperiment({
    experimentId: 'signed-run',
    hypothesisClaimId: 'claim-hyp',
    baselineWorldStateId: 'run-base',
    variantWorldStateId: 'unused',
    restoredWorldStateId: 'unused',
    verifyEvidenceIds: [],
    status: 'designed',
    executed: false,
    baselineRestored: false,
  });
  const design = await writeDraft(service, 'experiment', plan);
  const receipts = new GpuExecutionReceipts(resolver, () => 'test-receipt-key');
  const refs = seedExecutionEvidence(receipts, sessionId, 'signed-run');
  return { ...harness, design, receipts, refs };
}

describe('experiments a delegated child signed', () => {
  it('names a signed experiment still designed, and none once it is closed', async () => {
    const { service, sessionId, resolver, design, receipts, refs } = await designedRun();
    const release = grantDelegatedArtifactAccess('executor-signer', sessionId, [], ['experiment'], resolver);
    try {
      for (const ref of Object.values(refs))
        grantDelegatedOutput('executor-signer', ref.uri, ref.expectedHash.replace(/^sha256:/, ''));
      expect(await openSignedExperiments('executor-signer', sessionId, { service, receipts })).toEqual([
        { experimentId: 'signed-run', status: 'designed' },
      ]);

      for (const id of ['run-variant', 'run-restored']) await writeDraft(service, 'world_state', baselineWorld(id));
      await writeDraft(
        service,
        'evidence',
        evidenceOf('run-restored', { uri: refs.restored.uri, hash: refs.restored.expectedHash }, 'ev-signed-run'),
      );
      await writeDraft(
        service,
        'experiment',
        {
          ...recordedExperiment({
            experimentId: 'signed-run',
            hypothesisClaimId: 'claim-hyp',
            baselineWorldStateId: 'run-base',
            variantWorldStateId: 'run-variant',
            restoredWorldStateId: 'run-restored',
            verifyEvidenceIds: ['ev-signed-run'],
            status: 'rolled_back',
          }),
          executionEvidence: refs,
        },
        { supersedes: design.manifest.artifactId },
      );
      expect(await openSignedExperiments('executor-signer', sessionId, { service, receipts })).toEqual([]);
    } finally {
      release();
    }
  });

  it('names a signed experiment that has no record, and ignores receipts the child did not sign', async () => {
    const { service, sessionId, resolver, receipts } = await designedRun();
    const unrecorded = seedExecutionEvidence(receipts, sessionId, 'unrecorded-run');
    const release = grantDelegatedArtifactAccess('executor-unrecorded', sessionId, [], ['experiment'], resolver);
    try {
      expect(await openSignedExperiments('executor-unrecorded', sessionId, { service, receipts })).toEqual([]);
      grantDelegatedOutput(
        'executor-unrecorded',
        unrecorded.baseline.uri,
        unrecorded.baseline.expectedHash.replace(/^sha256:/, ''),
      );
      expect(await openSignedExperiments('executor-unrecorded', sessionId, { service, receipts })).toEqual([
        { experimentId: 'unrecorded-run', status: null },
      ]);
    } finally {
      release();
    }
  });
});
