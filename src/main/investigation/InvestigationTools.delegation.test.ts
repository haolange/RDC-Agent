import { describe, expect, it } from 'vitest';
import { delegatedContentReads, grantDelegatedArtifactAccess } from '../sessions/artifacts/DelegatedArtifactAccess';
import { GpuExecutionReceipts } from '../gpu-tool/GpuExecutionReceipts';
import { seedExecutionEvidence } from '../testing/investigationExecutionFixtures';
import {
  baselineWorld,
  createInvestigationHarness,
  evidenceOf,
  hypothesisClaim,
  observedClaim,
  recordedExperiment,
  sampleChallenge,
  writeDraft,
  reopenInvestigationHarness,
} from '../testing/investigationTestFixtures';
import { createInvestigationTools } from './InvestigationTools';
import { collectInvestigationClosingFacts } from './investigationClosingFacts';
describe('delegated investigation writes', () => {
  it('recovers only the open experiment’s signed calls for the owner without granting them to its reviewer', async () => {
    const { resolver, service, sessionId } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('base'));
    await writeDraft(service, 'claim', hypothesisClaim('base'));
    const design = recordedExperiment({
      experimentId: 'trial',
      hypothesisClaimId: 'claim-hyp',
      baselineWorldStateId: 'base',
      variantWorldStateId: 'base',
      restoredWorldStateId: 'base',
      verifyEvidenceIds: [],
      status: 'designed',
      executed: false,
      baselineRestored: false,
    });
    const artifact = await service.writeRecord(sessionId, () => ({
      kind: 'experiment',
      mission: 'debugger',
      status: 'draft',
      title: 'Trial',
      summary: 'Planned comparison',
      record: design,
    }));
    const store = new GpuExecutionReceipts(resolver, () => 'test-receipt-key');
    seedExecutionEvidence(store, sessionId, 'another-trial');
    const openIntervention = async () =>
      collectInvestigationClosingFacts(await service.snapshot(sessionId)).experiments.find(
        (item) => item.experimentId === 'trial',
      )?.signedInterventionOpen;
    expect(await openIntervention()).toBe(false);
    const refs = seedExecutionEvidence(store, sessionId, design.experimentId);
    const read = (id: string) =>
      createInvestigationTools(id, { service })
        .find((tool) => tool.name === 'investigation_read')!
        .execute('read-experiment', { artifactId: artifact.manifest.artifactId });
    const root = await read(sessionId);
    expect(root.details).toMatchObject({
      record: { status: 'designed' },
      signedCalls: Object.values(refs).map((ref) => ({ experimentId: 'trial', ref })),
    });
    expect(await openIntervention()).toBe(true);
    const release = grantDelegatedArtifactAccess('trial-review', sessionId, [artifact.contentUri], [], resolver);
    try {
      const delegated = await read('trial-review');
      expect(delegated.isError).not.toBe(true);
      expect(JSON.stringify(delegated)).not.toContain(refs.baseline.uri);
    } finally {
      release();
    }
  });
  it('exposes authoritative version metadata without granting the predecessor or permitting a false hash', async () => {
    const { service, resolver, sessionId } = createInvestigationHarness();
    const first = await writeDraft(service, 'world_state', baselineWorld('versioned-world'));
    const revised = await writeDraft(service, 'world_state', baselineWorld('versioned-world'), {
      supersedes: first.manifest.artifactId,
    });
    const release = grantDelegatedArtifactAccess('version-reader', sessionId, [revised.contentUri], [], resolver);
    try {
      const tools = createInvestigationTools('version-reader', { service });
      const read = tools.find((tool) => tool.name === 'investigation_read')!;
      await tools.find((tool) => tool.name === 'investigation_list')!.execute('list-before-read', {});
      expect(delegatedContentReads('version-reader')).toEqual([]);
      const result = await read.execute('read', {
        artifactId: revised.manifest.artifactId,
        expectedHash: revised.contentHash,
      });
      expect(result.isError).not.toBe(true);
      expect(delegatedContentReads('version-reader')).toEqual([{ uri: revised.contentUri, hash: revised.contentHash }]);
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining(
          JSON.stringify({
            artifactId: revised.manifest.artifactId,
            recordKey: 'versioned-world',
            status: revised.manifest.status,
            contentRef: revised.contentUri,
            contentHash: revised.contentHash,
            supersedes: first.manifest.artifactId,
          }),
        ),
      });
      const list = await tools.find((tool) => tool.name === 'investigation_list')!.execute('list', {});
      expect(list.details).toMatchObject({ count: 1 });
      expect(list.content[0]).toMatchObject({
        text: expect.stringContaining(`"supersedes":"${first.manifest.artifactId}"`),
      });
      expect((await read.execute('predecessor', { artifactId: first.manifest.artifactId })).isError).toBe(true);
      expect(
        (
          await read.execute('forged-hash', {
            artifactId: revised.manifest.artifactId,
            expectedHash: `sha256:${'0'.repeat(64)}`,
          })
        ).isError,
      ).toBe(true);
      expect((await service.snapshot(sessionId)).record(first.manifest.artifactId).manifest.status).toBe('superseded');
    } finally {
      release();
    }
    const original = await createInvestigationTools(sessionId, { service })
      .find((tool) => tool.name === 'investigation_read')!
      .execute('original', { artifactId: first.manifest.artifactId });
    expect(original.content[0]).toMatchObject({ text: expect.stringContaining('"supersedes":null') });
  });
  it('persists an open ready Challenge using exact granted Investigation provenance and rejects empty, false, or ungranted sources', async () => {
    const { service, resolver, sessionId, sessionPath } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('review-world'));
    const claim = await writeDraft(service, 'claim', observedClaim('review-world', 'review-claim'));
    const unrelated = await writeDraft(service, 'claim', observedClaim('review-world', 'other-claim'));
    const release = grantDelegatedArtifactAccess(
      'review-child',
      sessionId,
      [claim.contentUri],
      ['challenge'],
      resolver,
    );
    try {
      const tools = createInvestigationTools('review-child', { service });
      const read = tools.find((tool) => tool.name === 'investigation_read')!;
      const write = tools.find((tool) => tool.name === 'investigation_write')!;
      const source = await read.execute('source', { artifactId: claim.manifest.artifactId });
      expect(source.details).toMatchObject({ ok: true, contentHash: claim.contentHash });
      const input = {
        kind: 'challenge',
        mission: 'debugger',
        title: 'Bounded review',
        summary: 'Missing distinguishing evidence',
        worldStateId: 'review-world',
        status: 'ready',
        record: sampleChallenge({ targetId: 'review-claim' }),
      };
      // A target the delegation did not grant cannot be cited, so nothing can be derived and the write is refused.
      const ungrantedTarget = await write.execute('ungranted-target', {
        ...input,
        record: sampleChallenge({ challengeId: 'ch-other', targetId: 'other-claim' }),
      });
      expect(ungrantedTarget.details).toMatchObject({ code: 'INVESTIGATION_READY_DENIED' });
      expect(JSON.stringify(ungrantedTarget.content)).toContain('Cite the records it rests on in sourceRefs');
      expect(
        (
          await write.execute('false-hash', {
            ...input,
            sourceRefs: [{ artifactId: claim.manifest.artifactId, expectedHash: `sha256:${'0'.repeat(64)}` }],
          })
        ).isError,
      ).toBe(true);
      expect(
        (
          await write.execute('ungranted', {
            ...input,
            sourceRefs: [{ artifactId: unrelated.manifest.artifactId, expectedHash: unrelated.contentHash }],
          })
        ).isError,
      ).toBe(true);
      // Left out, the sources are the granted versions the body names, and the result says so.
      const derived = await write.execute('derived', { ...input, sourceRefs: [] });
      expect(derived.isError).not.toBe(true);
      expect(JSON.stringify(derived.content)).toContain(
        `filled\\tsourceRefs\\t${claim.manifest.artifactId} ${claim.contentHash}`,
      );
      const result = await write.execute('ready', {
        ...input,
        sourceRefs: [{ artifactId: claim.manifest.artifactId, expectedHash: claim.contentHash }],
      });
      expect(result.isError).not.toBe(true);
      const challenges = (await service.snapshot(sessionId)).list({ kind: 'challenge', status: 'ready' });
      expect(challenges).toHaveLength(1);
      const persisted = (await reopenInvestigationHarness(sessionPath).service.snapshot(sessionId)).record(
        challenges[0].artifactId,
      );
      expect(persisted.manifest).toMatchObject({
        status: 'ready',
        sourceRefs: [{ artifactId: claim.manifest.artifactId, expectedHash: claim.contentHash }],
      });
      expect(persisted.record).toMatchObject({ status: 'open', targetRef: { type: 'claim', id: 'review-claim' } });
    } finally {
      release();
    }
  });

  it('records a knowledge proposal only under its granted kind, resting each item on a source the session can read', async () => {
    const { service, resolver, sessionId, sessionPath } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('distill-world'));
    const claim = await writeDraft(service, 'claim', observedClaim('distill-world', 'distill-claim'));
    const item = {
      action: 'add',
      type: 'pattern',
      title: 'Mechanism stated without capture ids',
      body: 'When the condition holds, check the distinguishing value first.',
      rationale: 'The investigation established it by direct observation.',
      scope: { api: 'Vulkan' },
      verification: { level: 'observed', note: 'Observed in replay.' },
      sourceRefs: [{ uri: claim.contentUri, expectedHash: claim.contentHash }],
      relatedCards: [],
    };
    const input = {
      kind: 'knowledge_proposal',
      mission: 'debugger',
      title: 'Distilled knowledge',
      summary: 'One reusable check',
      status: 'ready',
      sourceRefs: [{ artifactId: claim.manifest.artifactId, expectedHash: claim.contentHash }],
    };
    const reviewer = grantDelegatedArtifactAccess(
      'review-only',
      sessionId,
      [claim.contentUri],
      ['challenge'],
      resolver,
    );
    try {
      const write = createInvestigationTools('review-only', { service }).find(
        (tool) => tool.name === 'investigation_write',
      )!;
      expect((await write.execute('ungranted-kind', { ...input, record: { items: [item] } })).details).toMatchObject({
        code: 'INVESTIGATION_SESSION_DENIED',
      });
    } finally {
      reviewer();
    }
    const release = grantDelegatedArtifactAccess(
      'researcher-child',
      sessionId,
      [claim.contentUri],
      ['knowledge_proposal'],
      resolver,
    );
    try {
      const write = createInvestigationTools('researcher-child', { service }).find(
        (tool) => tool.name === 'investigation_write',
      )!;
      const attempt = (record: unknown) => write.execute('proposal', { ...input, record });
      expect((await attempt({ items: [{ ...item, sourceRefs: [] }] })).details).toMatchObject({
        code: 'INVESTIGATION_SCHEMA_INVALID',
      });
      expect((await attempt({ items: [{ ...item, action: 'extend' }] })).details).toMatchObject({
        code: 'INVESTIGATION_SCHEMA_INVALID',
      });
      expect(
        (
          await attempt({
            items: [{ ...item, sourceRefs: [{ uri: claim.contentUri, expectedHash: `sha256:${'0'.repeat(64)}` }] }],
          })
        ).details,
      ).toMatchObject({ code: 'INVESTIGATION_HASH_MISMATCH' });
      expect(
        (await write.execute('other-kind', { ...input, kind: 'claim', record: observedClaim('distill-world', 'x') }))
          .details,
      ).toMatchObject({ code: 'INVESTIGATION_SESSION_DENIED' });
      const written = await attempt({ items: [item] });
      expect(written.isError).not.toBe(true);
    } finally {
      release();
    }
    const [proposal] = (await service.snapshot(sessionId)).list({ kind: 'knowledge_proposal' });
    const persisted = (await reopenInvestigationHarness(sessionPath).service.snapshot(sessionId)).record(
      proposal.artifactId,
    );
    expect(persisted.manifest).toMatchObject({
      kind: 'knowledge_proposal',
      status: 'ready',
      recordType: 'KnowledgeProposal',
    });
    expect(persisted.record).toEqual({ items: [item] });
  });

  it('requires the exact parent content URI for a child to list and read a cited record', async () => {
    const { service, resolver, sessionId } = createInvestigationHarness();
    const cited = await writeDraft(service, 'world_state', baselineWorld('cited-world'), { mission: 'debugger' });
    const unrelated = await writeDraft(service, 'world_state', baselineWorld('unrelated-world'), {
      mission: 'debugger',
    });
    const deniedRelease = grantDelegatedArtifactAccess('child-with-id-only', sessionId, [], [], resolver);
    try {
      const tools = createInvestigationTools('child-with-id-only', { service });
      const list = await tools.find((tool) => tool.name === 'investigation_list')!.execute('list', {});
      const read = await tools
        .find((tool) => tool.name === 'investigation_read')!
        .execute('read', { artifactId: cited.manifest.artifactId });
      expect(list.details).toMatchObject({ count: 0 });
      expect(read.details).toMatchObject({
        code: 'INVESTIGATION_SESSION_DENIED',
        details: { artifactCode: 'ARTIFACT_SESSION_DENIED' },
      });
    } finally {
      deniedRelease();
    }

    const allowedRelease = grantDelegatedArtifactAccess('child-with-uri', sessionId, [cited.contentUri], [], resolver);
    try {
      const tools = createInvestigationTools('child-with-uri', { service });
      const list = await tools.find((tool) => tool.name === 'investigation_list')!.execute('list', {});
      const read = await tools
        .find((tool) => tool.name === 'investigation_read')!
        .execute('read', { artifactId: cited.manifest.artifactId });
      const other = await tools
        .find((tool) => tool.name === 'investigation_read')!
        .execute('other', { artifactId: unrelated.manifest.artifactId });
      expect(list.details).toMatchObject({ count: 1 });
      expect(list.content[0]).toMatchObject({ text: expect.stringContaining(cited.contentUri) });
      expect(read.details).toMatchObject({ ok: true, contentUri: cited.contentUri, contentHash: cited.contentHash });
      expect(other.details).toMatchObject({
        code: 'INVESTIGATION_SESSION_DENIED',
        details: { artifactCode: 'ARTIFACT_SESSION_DENIED' },
      });
    } finally {
      allowedRelease();
    }
  });

  it('resolves a record id a child names to the version its delegation granted', async () => {
    const { service, resolver, sessionId } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('named-world'));
    const first = await writeDraft(service, 'claim', hypothesisClaim('named-world'));
    const release = grantDelegatedArtifactAccess('named-child', sessionId, [first.contentUri], [], resolver);
    const second = await service.writeRecord(sessionId, () => ({
      kind: 'claim',
      mission: 'debugger',
      title: 'narrowed',
      summary: 'narrowed',
      record: { ...hypothesisClaim('named-world'), statement: 'The narrowed pixel error is caused by the shader.' },
      supersedes: first.manifest.artifactId,
    }));
    try {
      const read = createInvestigationTools('named-child', { service }).find(
        (tool) => tool.name === 'investigation_read',
      )!;
      const granted = await read.execute('granted', { artifactId: 'claim-hyp' });
      expect(granted.details).toMatchObject({ ok: true, artifactId: first.manifest.artifactId });
      expect(second.manifest.artifactId).not.toBe(first.manifest.artifactId);
    } finally {
      release();
    }
    const current = await createInvestigationTools(sessionId, { service })
      .find((tool) => tool.name === 'investigation_read')!
      .execute('owner', { artifactId: 'claim-hyp' });
    expect(current.details).toMatchObject({ ok: true, artifactId: second.manifest.artifactId });
  });

  it('lets the executor that signed an experiment record its measured states and close it without a parent design', async () => {
    const { resolver, service, sessionId } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('measured-base'));
    await writeDraft(service, 'claim', hypothesisClaim('measured-base'));
    const refs = seedExecutionEvidence(new GpuExecutionReceipts(resolver, () => 'test-receipt-key'), sessionId, 'ran');
    const release = grantDelegatedArtifactAccess(
      'executor-child',
      sessionId,
      [],
      ['world_state', 'evidence', 'experiment'],
      resolver,
    );
    const write = createInvestigationTools('executor-child', { service }).find(
      (tool) => tool.name === 'investigation_write',
    )!;
    const draft = (kind: string, record: unknown) =>
      write.execute(kind, { kind, mission: 'debugger', title: kind, summary: kind, record });
    try {
      for (const id of ['measured-variant', 'measured-restored'])
        expect((await draft('world_state', baselineWorld(id))).isError).not.toBe(true);
      const verify = evidenceOf(
        'measured-restored',
        { uri: refs.restored.uri, hash: refs.restored.expectedHash },
        'ev-ran',
      );
      expect((await draft('evidence', verify)).isError).not.toBe(true);
      const closed = await draft('experiment', {
        ...recordedExperiment({
          experimentId: 'ran',
          hypothesisClaimId: 'claim-hyp',
          baselineWorldStateId: 'measured-base',
          variantWorldStateId: 'measured-variant',
          restoredWorldStateId: 'measured-restored',
          verifyEvidenceIds: ['ev-ran'],
          status: 'rolled_back',
        }),
        executionEvidence: refs,
      });
      expect(closed.isError).not.toBe(true);
    } finally {
      release();
    }
    expect((await service.snapshot(sessionId)).list({ kind: 'experiment' })).toHaveLength(1);
  });

  it("lets the executor close its parent's design of the same experiment, and replace no other parent record", async () => {
    const { resolver, service, sessionId } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('design-base'));
    const hypothesis = await writeDraft(service, 'claim', hypothesisClaim('design-base'));
    const {
      variantWorldStateId: _variant,
      restoredWorldStateId: _restored,
      ...plan
    } = recordedExperiment({
      experimentId: 'designed-run',
      hypothesisClaimId: 'claim-hyp',
      baselineWorldStateId: 'design-base',
      variantWorldStateId: 'unused',
      restoredWorldStateId: 'unused',
      verifyEvidenceIds: [],
      status: 'designed',
      executed: false,
      baselineRestored: false,
    });
    const design = await writeDraft(service, 'experiment', plan);
    const refs = seedExecutionEvidence(
      new GpuExecutionReceipts(resolver, () => 'test-receipt-key'),
      sessionId,
      'designed-run',
    );
    const release = grantDelegatedArtifactAccess(
      'executor-child',
      sessionId,
      [],
      ['world_state', 'evidence', 'experiment', 'claim'],
      resolver,
    );
    const write = createInvestigationTools('executor-child', { service }).find(
      (tool) => tool.name === 'investigation_write',
    )!;
    const draft = (kind: string, record: unknown, supersedes?: string) =>
      write.execute(kind, { kind, mission: 'debugger', title: kind, summary: kind, record, supersedes });
    const closed = (experimentId: string) => ({
      ...recordedExperiment({
        experimentId,
        hypothesisClaimId: 'claim-hyp',
        baselineWorldStateId: 'design-base',
        variantWorldStateId: 'design-variant',
        restoredWorldStateId: 'design-restored',
        verifyEvidenceIds: ['ev-designed-run'],
        status: 'rolled_back',
      }),
      executionEvidence: refs,
    });
    try {
      for (const id of ['design-variant', 'design-restored']) await draft('world_state', baselineWorld(id));
      await draft(
        'evidence',
        evidenceOf('design-restored', { uri: refs.restored.uri, hash: refs.restored.expectedHash }, 'ev-designed-run'),
      );
      const renamed = await draft('experiment', closed('other-run'), design.manifest.artifactId);
      expect(renamed.isError).toBe(true);
      expect(JSON.stringify(renamed.content)).toContain('replacing a parent artifact');
      expect(JSON.stringify(renamed.content)).toContain('give your record a new id');
      const claim = await draft(
        'claim',
        { ...hypothesisClaim('design-base'), title: 'rewritten' },
        hypothesis.manifest.artifactId,
      );
      expect(claim.isError).toBe(true);
      // The executor names the design it settles by its experimentId, as the delegating task does.
      expect((await draft('experiment', closed('designed-run'), 'designed-run')).isError).not.toBe(true);
    } finally {
      release();
    }
    expect((await service.snapshot(sessionId)).lookup().getExperiment('designed-run')).toMatchObject({
      status: 'rolled_back',
    });
  });

  it('lets a review settle any open Challenge its grant contains, keeping what it disputes', async () => {
    const { resolver, service, sessionId } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('review-base'));
    await writeDraft(service, 'claim', hypothesisClaim('review-base'));
    const open = sampleChallenge({ targetId: 'claim-hyp' });
    const earlier = await writeDraft(service, 'challenge', open);
    const other = await writeDraft(service, 'challenge', { ...open, challengeId: 'challenge-delivered' });
    const kept = await writeDraft(service, 'challenge', { ...open, challengeId: 'challenge-kept' });
    await writeDraft(service, 'challenge', { ...open, challengeId: 'challenge-outside' });
    const release = grantDelegatedArtifactAccess(
      'later-review',
      sessionId,
      [earlier.contentUri, other.contentUri, kept.contentUri],
      ['challenge'],
      resolver,
    );
    const write = createInvestigationTools('later-review', { service }).find(
      (tool) => tool.name === 'investigation_write',
    )!;
    const settle = (record: unknown) =>
      write.execute('settle', {
        kind: 'challenge',
        mission: 'debugger',
        title: 'Challenge',
        summary: 'Re-review',
        record,
      });
    try {
      // Reworded and without supersedes: the host closes the named Challenge and keeps its dispute.
      const resolved = await settle({
        ...open,
        statement: 'A reworded dispute.',
        status: 'resolved',
        resolutionClaimId: 'claim-hyp',
      });
      expect(resolved.isError).not.toBe(true);
      expect(JSON.stringify(resolved.content)).toContain('settled');
      // A named Challenge can also be left as it is, with the reason.
      const left = await settle({
        ...open,
        challengeId: 'challenge-kept',
        status: 'wont_fix',
        resolutionNote: 'Leaves the conclusion as written.',
      });
      expect(left.isError).not.toBe(true);
      // A granted Challenge the capsule never named (it came with the evidence closure) can be settled too.
      const delivered = await settle({
        ...open,
        challengeId: 'challenge-delivered',
        status: 'wont_fix',
        resolutionNote: 'Leaves the conclusion as written.',
      });
      expect(delivered.isError).not.toBe(true);
      // A Challenge outside the grant stays the parent's to settle.
      const outside = await settle({
        ...open,
        challengeId: 'challenge-outside',
        status: 'wont_fix',
        resolutionNote: 'Leaves the conclusion as written.',
      });
      expect(outside.isError).toBe(true);
    } finally {
      release();
    }
    const current = (await service.snapshot(sessionId)).currentRecordVersion('challenge', open.challengeId)!;
    expect((await service.snapshot(sessionId)).record(current.artifactId).record).toMatchObject({
      status: 'resolved',
      statement: open.statement,
    });
    expect(
      collectInvestigationClosingFacts(await service.snapshot(sessionId)).openChallenges.map(
        (item) => item.challengeId,
      ),
    ).toEqual(['challenge-outside']);
  });

  it("tells a child that reuses a parent's record id what it can do instead", async () => {
    const { resolver, service, sessionId } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('reuse-base'));
    const parentClaim = await writeDraft(service, 'claim', hypothesisClaim('reuse-base'));
    const release = grantDelegatedArtifactAccess('reuser', sessionId, [parentClaim.contentUri], ['claim'], resolver);
    const write = createInvestigationTools('reuser', { service }).find((tool) => tool.name === 'investigation_write')!;
    try {
      const reused = await write.execute('reuse', {
        kind: 'claim',
        mission: 'debugger',
        title: 'Revised',
        summary: 'Revised',
        record: { ...hypothesisClaim('reuse-base'), statement: 'A revised statement.' },
      });
      expect(reused.isError).toBe(true);
      expect(JSON.stringify(reused.content)).toContain('give your record a new id');
    } finally {
      release();
    }
  });

  it('designs an experiment on its baseline alone and requires the measured states once it closes', async () => {
    const { service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('plan-base'));
    await writeDraft(service, 'claim', hypothesisClaim('plan-base'));
    const {
      variantWorldStateId: _variant,
      restoredWorldStateId: _restored,
      ...design
    } = recordedExperiment({
      experimentId: 'planned',
      hypothesisClaimId: 'claim-hyp',
      baselineWorldStateId: 'plan-base',
      variantWorldStateId: 'unused',
      restoredWorldStateId: 'unused',
      verifyEvidenceIds: [],
      status: 'designed',
      executed: false,
      baselineRestored: false,
    });
    expect((await writeDraft(service, 'experiment', design)).manifest.kind).toBe('experiment');
    await expect(
      async () => await writeDraft(service, 'experiment', { ...design, experimentId: 'closed', status: 'recorded' }),
    ).rejects.toThrow(/variantWorldStateId/);
  });

  it('creates durable root-owned output with a new explicit id but cannot supersede a read-granted parent record', async () => {
    const { service, resolver, sessionId, sessionPath } = createInvestigationHarness();
    const parent = await writeDraft(service, 'world_state', baselineWorld('parent-world'), { mission: 'debugger' });
    const release = grantDelegatedArtifactAccess('child', sessionId, [parent.contentUri], ['world_state'], resolver);
    const write = createInvestigationTools('child', { service }).find((tool) => tool.name === 'investigation_write')!;
    try {
      const blocked = await write.execute('denied', {
        kind: 'world_state',
        mission: 'debugger',
        title: 'replace',
        summary: 'replace',
        record: baselineWorld('parent-world'),
        supersedes: parent.manifest.artifactId,
      });
      expect(blocked.isError).toBe(true);
      expect((await service.snapshot(sessionId)).record(parent.manifest.artifactId).manifest.status).not.toBe(
        'superseded',
      );
      const created = await write.execute('create', {
        kind: 'world_state',
        mission: 'debugger',
        title: 'child',
        summary: 'child',
        record: baselineWorld('child-world'),
        artifactId: 'child-output',
      });
      expect(created.isError).not.toBe(true);
      expect((await service.snapshot(sessionId)).record('child-output').record).toMatchObject({
        worldStateId: 'child-world',
      });
    } finally {
      release();
    }
    const reopened = reopenInvestigationHarness(sessionPath);
    expect((await reopened.service.snapshot(sessionId)).record('child-output').record).toMatchObject({
      worldStateId: 'child-world',
    });
    await expect(async () =>
      (await reopened.service.snapshot('unrelated-session')).record('child-output'),
    ).rejects.toThrow();
  });

  it('lets a delegated reviewer write only the kinds its profile grants, narrowed again by each nested delegation', async () => {
    const { service, resolver, sessionId } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('kind-world'));
    const claim = await writeDraft(service, 'claim', observedClaim('kind-world', 'kind-claim'));
    const releaseReviewer = grantDelegatedArtifactAccess(
      'kind-reviewer',
      sessionId,
      [claim.contentUri],
      ['challenge'],
      resolver,
    );
    const releaseNested = grantDelegatedArtifactAccess(
      'kind-nested',
      'kind-reviewer',
      [claim.contentUri],
      ['claim', 'challenge'],
      resolver,
    );
    try {
      const rerate = {
        kind: 'claim',
        mission: 'debugger',
        title: 'Re-rated',
        summary: 'Re-rated',
        record: observedClaim('kind-world', 'rerated-claim'),
      };
      for (const child of ['kind-reviewer', 'kind-nested']) {
        const write = createInvestigationTools(child, { service }).find((tool) => tool.name === 'investigation_write')!;
        expect((await write.execute('rerate', rerate)).details).toMatchObject({
          details: { artifactCode: 'ARTIFACT_SESSION_DENIED' },
        });
      }
      const rootWrite = createInvestigationTools(sessionId, { service }).find(
        (tool) => tool.name === 'investigation_write',
      )!;
      expect((await rootWrite.execute('root', rerate)).isError).not.toBe(true);
      expect((await service.snapshot(sessionId)).list({ kind: 'claim' })).toHaveLength(2);
    } finally {
      releaseNested();
      releaseReviewer();
    }
  });

  it('lets a child revise what it wrote or inherited, names the clash otherwise, and lets an executor close a design in any terminal status', async () => {
    const { resolver, service, sessionId } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('own-base'));
    const parentClaim = await writeDraft(service, 'claim', hypothesisClaim('own-base', 'claim-parent'));
    const inherited = await writeDraft(service, 'claim', hypothesisClaim('own-base', 'claim-inherited'));
    const release = grantDelegatedArtifactAccess(
      'reviser',
      sessionId,
      [parentClaim.contentUri, inherited.contentUri],
      ['claim', 'claim_set', 'experiment'],
      resolver,
      [inherited.contentUri],
    );
    const write = createInvestigationTools('reviser', { service }).find((tool) => tool.name === 'investigation_write')!;
    const send = (record: unknown, extras: Record<string, unknown> = {}, kind = 'claim') =>
      write.execute(kind, { kind, mission: 'debugger', title: kind, summary: kind, record, ...extras });
    const text = (result: { content: Array<{ type: string; text?: string }> }) =>
      result.content.map((part) => part.text ?? '').join('\n');
    try {
      const written = await send(hypothesisClaim('own-base', 'claim-child'));
      expect(written.isError).not.toBe(true);
      const writtenId = (written.details as { manifest: { artifactId: string } }).manifest.artifactId;
      // Its own record, by id: a new version of it.
      const revised = await send({ ...hypothesisClaim('own-base', 'claim-child'), statement: 'Revised by the child.' });
      expect(revised.isError).not.toBe(true);
      expect(text(revised)).toContain(`revised\tclaim-child\tsupersedes ${writtenId}`);
      // A record an earlier execution of its Task wrote: also its own.
      const again = await send({ ...hypothesisClaim('own-base', 'claim-inherited'), statement: 'Revised again.' });
      expect(text(again)).toContain(`revised\tclaim-inherited\tsupersedes ${inherited.manifest.artifactId}`);
      // The parent's record stays the parent's: the clash names it and says what to do instead.
      const foreign = await send({ ...hypothesisClaim('own-base', 'claim-parent'), statement: 'Mine now.' });
      expect(foreign.isError).toBe(true);
      expect(text(foreign)).toContain(`claim ${parentClaim.manifest.artifactId} (status draft)`);
      expect(text(foreign)).toContain('give your record a new id and cite the original in sourceRefs');
      const named = await send(hypothesisClaim('own-base', 'claim-other'), { supersedes: 'claim-parent' });
      expect(text(named)).toContain('replacing a parent artifact');
      // Its own clash names the record without the advice meant for a record it did not write.
      const own = await send({ items: [hypothesisClaim('own-base', 'claim-in-set')] }, {}, 'claim_set');
      expect(own.isError).not.toBe(true);
      const clash = await send(hypothesisClaim('own-base', 'claim-in-set'));
      expect(clash.isError).toBe(true);
      expect(text(clash)).toMatch(/claim-in-set already exists in claim_set invart-\S+ \(status draft\)/);
      expect(text(clash)).not.toContain('give your record a new id');
    } finally {
      release();
    }
    expect((await service.snapshot(sessionId)).currentRecordVersion('claim', 'claim-parent')?.artifactId).toBe(
      parentClaim.manifest.artifactId,
    );

    // An executor settles its parent's design as failed or aborted as well as recorded or rolled back.
    for (const status of ['failed', 'aborted'] as const) {
      const experimentId = `design-${status}`;
      const {
        variantWorldStateId: _v,
        restoredWorldStateId: _r,
        ...plan
      } = recordedExperiment({
        experimentId,
        hypothesisClaimId: 'claim-parent',
        baselineWorldStateId: 'own-base',
        variantWorldStateId: 'unused',
        restoredWorldStateId: 'unused',
        verifyEvidenceIds: [],
        status: 'designed',
        executed: false,
        baselineRestored: false,
      });
      await writeDraft(service, 'experiment', plan);
      const executorRelease = grantDelegatedArtifactAccess(
        'executor-' + status,
        sessionId,
        [],
        ['experiment'],
        resolver,
      );
      try {
        const executor = createInvestigationTools('executor-' + status, { service }).find(
          (tool) => tool.name === 'investigation_write',
        )!;
        const closed = await executor.execute('close', {
          kind: 'experiment',
          mission: 'debugger',
          title: status,
          summary: status,
          record: { ...plan, status, rollback: { executed: false, baselineRestored: false, verifyEvidenceIds: [] } },
        });
        expect(closed.isError).not.toBe(true);
      } finally {
        executorRelease();
      }
      expect((await service.snapshot(sessionId)).lookup().getExperiment(experimentId)).toMatchObject({ status });
    }
  });
});
