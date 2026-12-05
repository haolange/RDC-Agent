import { describe, expect, it } from 'vitest';
import {
  baselineWorld,
  createInvestigationHarness,
  hypothesisClaim,
  recordedExperiment,
  writeDraft,
} from '../testing/investigationTestFixtures';
import { createInvestigationTools } from './InvestigationTools';

describe('investigation_write', () => {
  it('tells a write of a multi-variable Experiment that its result is group localization', async () => {
    const { service, sessionId } = createInvestigationHarness();
    writeDraft(service, 'world_state', baselineWorld('base'));
    writeDraft(service, 'claim', hypothesisClaim('base'));
    const write = createInvestigationTools(sessionId, { service }).find((tool) => tool.name === 'investigation_write')!;
    const designed = (experimentId: string, changedVariables: string[]) =>
      write.execute(experimentId, {
        kind: 'experiment',
        mission: 'debugger',
        title: experimentId,
        summary: experimentId,
        record: {
          ...recordedExperiment({
            experimentId,
            hypothesisClaimId: 'claim-hyp',
            baselineWorldStateId: 'base',
            variantWorldStateId: 'base',
            restoredWorldStateId: 'base',
            verifyEvidenceIds: [],
            status: 'designed',
            executed: false,
            baselineRestored: false,
          }),
          changedVariables,
        },
      });
    const text = (result: Awaited<ReturnType<typeof designed>>) =>
      result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');

    const grouped = await designed('exp-group', ['pixel-shader', 'blend-state', 'depth-bias']);
    expect(grouped.isError).not.toBe(true);
    expect(text(grouped)).toContain('group localization');
    expect(text(grouped)).toContain('delegate no Verifier review');

    const single = await designed('exp-single', ['pixel-shader']);
    expect(single.isError).not.toBe(true);
    expect(text(single)).not.toContain('group localization');
  });
});
