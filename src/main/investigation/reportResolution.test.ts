import { describe, expect, it } from 'vitest';
import { InvestigationError } from './investigationErrors';
import { resolveReport } from './reportResolution';
import type { ClaimRecord, EvidenceRecord, ExperimentRecord } from '@shared/types/renderdocInvestigation';

describe('report resolution', () => {
  it('resolves claims, experiments and the evidence closure, counting records that no longer resolve or verify', () => {
    const claim = { claimId: 'cl-1', statement: 'Shadow pass writes depth', evidenceIds: ['ev-2'] } as ClaimRecord;
    const experiment = { experimentId: 'ex-1' } as ExperimentRecord;
    const evidence = (id: string) => ({ evidenceId: id }) as EvidenceRecord;
    const resolved = resolveReport(
      {
        getWorldState: () => null,
        getClaim: (id) => (id === 'cl-1' ? claim : null),
        getEvidence: (id) => (id === 'ev-gone' ? null : evidence(id)),
        getExperiment: (id) => {
          if (id === 'ex-1') return experiment;
          throw new InvestigationError('INVESTIGATION_INVARIANT_VIOLATION', 'receipt no longer verifies');
        },
      },
      {
        title: 'Report',
        mission: 'analyzer',
        summary: 'Summary',
        claimIds: ['cl-1', 'cl-missing'],
        evidenceIds: ['ev-1', 'ev-gone', 'ev-2'],
        experimentIds: ['ex-1', 'ex-unverifiable'],
      },
    );
    expect(resolved).toEqual({
      claims: [claim],
      experiments: [experiment],
      evidence: [evidence('ev-1'), evidence('ev-2')],
      missing: { claims: 1, experiments: 1, evidence: 1 },
    });
  });
});
