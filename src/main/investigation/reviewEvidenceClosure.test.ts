import { describe, expect, it } from 'vitest';
import { REVIEW_CLOSURE_MAX_ADDED_REFS, reviewEvidenceClosure } from './reviewEvidenceClosure';
import type { InvestigationArtifactService } from './InvestigationArtifactService';

const uri = (name: string) => `session://investigation/${name}.json`;
function service(
  records: Array<{ name: string; kind: string; status?: string; record: unknown }>,
): InvestigationArtifactService {
  return {
    readGraphRecords: () =>
      records.map((item) => ({
        contentUri: uri(item.name),
        contentHash: 'h',
        manifest: { kind: item.kind, status: item.status ?? 'ready' },
        record: item.record,
      })),
  } as never;
}
const claim = (claimId: string, extra: Record<string, unknown> = {}) => ({
  claimId,
  worldStateId: 'ws-obs',
  experimentId: null,
  compactProvenance: null,
  ...extra,
});

describe('review evidence closure', () => {
  const records = [
    { name: 'claim-cause', kind: 'claim', record: claim('cause', { experimentId: 'exp-1' }) },
    { name: 'claim-anchor', kind: 'claim', record: claim('anchor') },
    {
      name: 'ev-anchor',
      kind: 'evidence',
      record: {
        evidenceId: 'ev-anchor',
        worldStateId: 'ws-obs',
        claimIds: ['anchor'],
        artifactRefs: [{ uri: 'session://tool-outputs/history.json', expectedHash: 'a' }],
      },
    },
    {
      name: 'ev-verify',
      kind: 'evidence',
      record: {
        evidenceId: 'ev-verify',
        worldStateId: 'ws-restored',
        claimIds: [],
        artifactRefs: [{ uri: 'session://tool-outputs/restored.png', expectedHash: 'b' }],
      },
    },
    {
      name: 'ev-stale',
      kind: 'evidence',
      status: 'superseded',
      record: {
        evidenceId: 'ev-stale',
        worldStateId: 'ws-obs',
        claimIds: ['cause'],
        artifactRefs: [{ uri: 'session://tool-outputs/old.json', expectedHash: 'c' }],
      },
    },
    { name: 'ws-obs', kind: 'world_state', record: { worldStateId: 'ws-obs' } },
    { name: 'ws-restored', kind: 'world_state', record: { worldStateId: 'ws-restored' } },
    {
      name: 'exp-1',
      kind: 'experiment',
      record: {
        experimentId: 'exp-1',
        hypothesisClaimId: 'anchor',
        baselineWorldStateId: 'ws-obs',
        variantWorldStateId: 'ws-missing',
        restoredWorldStateId: 'ws-restored',
        executionEvidence: {
          baseline: { uri: 'session://tool-outputs/r-baseline.json', expectedHash: 'd' },
          variant: { uri: 'session://tool-outputs/r-variant.json', expectedHash: 'e' },
        },
        rollback: { verifyEvidenceIds: ['ev-verify'] },
      },
    },
    {
      name: 'ch-1',
      kind: 'challenge',
      record: { challengeId: 'ch-1', targetRef: { type: 'experiment', id: 'exp-1' } },
    },
  ];

  it('follows granted records to the active records and raw artifacts they depend on', () => {
    const closure = reviewEvidenceClosure(service(records), 'owner', [uri('ch-1')]);
    expect(new Set(closure.refs)).toEqual(
      new Set([
        uri('ch-1'),
        uri('exp-1'),
        uri('claim-anchor'),
        uri('ev-anchor'),
        uri('ws-obs'),
        uri('ws-restored'),
        'session://tool-outputs/r-baseline.json',
        'session://tool-outputs/r-variant.json',
        uri('ev-verify'),
        'session://tool-outputs/history.json',
        'session://tool-outputs/restored.png',
      ]),
    );
    expect(closure.refs[0]).toBe(uri('ch-1'));
    expect(closure.omitted).toEqual([]);
    expect(closure.refs).not.toContain('session://tool-outputs/old.json');
  });

  it('includes evidence and its artifacts when it shares a claim world state without a claim link', () => {
    const earlierEvidence = {
      name: 'ev-earlier',
      kind: 'evidence',
      record: {
        evidenceId: 'ev-earlier',
        worldStateId: 'ws-obs',
        claimIds: [],
        artifactRefs: [{ uri: 'session://tool-outputs/earlier.json', expectedHash: 'f' }],
      },
    };
    const closure = reviewEvidenceClosure(service([...records, earlierEvidence]), 'owner', [uri('claim-anchor')]);
    expect(closure.refs).toContain(uri('ev-earlier'));
    expect(closure.refs).toContain('session://tool-outputs/earlier.json');
  });

  it('reports dependencies a nested parent cannot grant instead of granting them', () => {
    const closure = reviewEvidenceClosure(
      service(records),
      'owner',
      [uri('claim-anchor')],
      (ref) => !ref.endsWith('history.json'),
    );
    expect(closure.refs).toEqual([uri('claim-anchor'), uri('ws-obs'), uri('ev-anchor')]);
    expect(closure.omitted).toEqual([{ uri: 'session://tool-outputs/history.json', reason: 'outside-parent-grant' }]);
  });

  it('brings the open Challenges against a reviewed claim, so a later review can resolve them', () => {
    const against = (name: string, status: string) => ({
      name,
      kind: 'challenge',
      record: { challengeId: name, status, targetRef: { type: 'claim', id: 'anchor' } },
    });
    const closure = reviewEvidenceClosure(
      service([...records, against('ch-open', 'open'), against('ch-done', 'resolved')]),
      'owner',
      [uri('claim-anchor')],
    );
    expect(closure.refs).toContain(uri('ch-open'));
    expect(closure.refs).not.toContain(uri('ch-done'));
  });

  it('grants evidence named by the claim even when recorded in a different world state', () => {
    const source = { name: 'source', kind: 'claim', record: claim('source', { evidenceIds: ['ev-verify'] }) };
    const closure = reviewEvidenceClosure(service([...records, source]), 'owner', [uri('source')]);
    expect(closure.refs).toContain('session://tool-outputs/restored.png');
  });

  it('expands a granted or followed tool receipt to the images it lists, within the parent grant', () => {
    const listed: Record<string, string[]> = {
      'session://tool-outputs/history.json': [
        'session://tool-outputs/image-crop.png',
        'session://tool-outputs/image-source.png',
      ],
      'session://tool-outputs/direct.json': ['session://tool-outputs/image-direct.png'],
    };
    const closure = reviewEvidenceClosure(
      service(records),
      'owner',
      [uri('claim-anchor'), 'session://tool-outputs/direct.json'],
      (candidate) => candidate !== 'session://tool-outputs/image-source.png',
      (candidate) => listed[candidate] ?? [],
    );
    expect(closure.refs).toContain('session://tool-outputs/image-direct.png');
    expect(closure.refs).toContain('session://tool-outputs/image-crop.png');
    expect(closure.omitted).toEqual([
      { uri: 'session://tool-outputs/image-source.png', reason: 'outside-parent-grant' },
    ]);
  });

  it("grants an experiment's whole material set beyond the limit, raw phase readings included", () => {
    const phase = (name: string, worldStateId: string) => ({
      name,
      kind: 'evidence',
      record: {
        evidenceId: name,
        worldStateId,
        claimIds: [],
        artifactRefs: [{ uri: `session://tool-outputs/${name}-read.json`, expectedHash: 'p' }],
      },
    });
    // Enough unrelated evidence on the claim's world state to spend the whole budget first.
    const filler = Array.from({ length: REVIEW_CLOSURE_MAX_ADDED_REFS + 5 }, (_, index) => ({
      name: `filler-${index}`,
      kind: 'evidence',
      record: { evidenceId: `filler-${index}`, worldStateId: 'ws-claim', claimIds: [], artifactRefs: [] },
    }));
    const experiment = {
      name: 'exp-phase',
      kind: 'experiment',
      record: {
        experimentId: 'exp-phase',
        hypothesisClaimId: 'none',
        baselineWorldStateId: 'ws-base',
        variantWorldStateId: 'ws-variant',
        restoredWorldStateId: 'ws-back',
        executionEvidence: { variant: { uri: 'session://tool-outputs/r-phase.json', expectedHash: 'r' } },
        rollback: { verifyEvidenceIds: [] },
      },
    };
    const graph = [
      ...filler,
      {
        name: 'causal',
        kind: 'claim',
        record: claim('causal', { worldStateId: 'ws-claim', experimentId: 'exp-phase' }),
      },
      experiment,
      phase('ev-base', 'ws-base'),
      phase('ev-variant', 'ws-variant'),
      phase('ev-back', 'ws-back'),
    ];
    const closure = reviewEvidenceClosure(service(graph), 'owner', [uri('causal')], undefined, (candidate) =>
      candidate === 'session://tool-outputs/r-phase.json' ? ['session://tool-outputs/variant.png'] : [],
    );
    for (const required of [
      uri('exp-phase'),
      uri('ev-base'),
      uri('ev-variant'),
      uri('ev-back'),
      'session://tool-outputs/ev-variant-read.json',
      'session://tool-outputs/r-phase.json',
      'session://tool-outputs/variant.png',
    ])
      expect(closure.refs).toContain(required);
    expect(closure.omitted.some((item) => item.reason === 'limit')).toBe(true);
    expect(closure.missing).toEqual([]);
  });

  it('names experiment material a nested parent cannot grant', () => {
    const closure = reviewEvidenceClosure(
      service(records),
      'owner',
      [uri('claim-cause')],
      (ref) => ref !== 'session://tool-outputs/r-variant.json',
    );
    expect(closure.missing).toEqual(['session://tool-outputs/r-variant.json']);
  });
});
