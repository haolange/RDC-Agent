import { describe, expect, it } from 'vitest';
import {
  baselineWorld,
  createInvestigationHarness,
  evidenceOf,
  hypothesisClaim,
  observedClaim,
  projectClaim,
  recordedExperiment,
  sampleChallenge,
  seedNote,
  writeDraft,
} from '../testing/investigationTestFixtures';
import { createInvestigationTools } from './InvestigationTools';

describe('investigation_write', () => {
  it('tells a write of a multi-variable Experiment that its result is group localization', async () => {
    const { service, sessionId } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('base'));
    await writeDraft(service, 'claim', hypothesisClaim('base'));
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

  describe('what the program fills in', () => {
    const setup = () => {
      const harness = createInvestigationHarness();
      const tools = createInvestigationTools(harness.sessionId, { service: harness.service });
      const write = tools.find((tool) => tool.name === 'investigation_write')!;
      const read = tools.find((tool) => tool.name === 'investigation_read')!;
      const text = (result: { content: Array<{ type: string; text?: string }> }) =>
        result.content.map((part) => part.text ?? '').join('\n');
      const send = (kind: string, record: unknown, extras: Record<string, unknown> = {}) =>
        write.execute(kind, { kind, mission: 'debugger', title: kind, summary: kind, record, ...extras });
      const artifactOf = (result: { details?: unknown }) =>
        (result.details as { manifest: { artifactId: string } }).manifest.artifactId;
      return { ...harness, write, read, text, send, artifactOf };
    };

    it('turns a rewrite of a record id, an artifactId or any older version into a new version of the head', async () => {
      const { service, sessionId, send, text, artifactOf } = setup();
      await writeDraft(service, 'world_state', baselineWorld('base'));
      const first = await writeDraft(service, 'claim', hypothesisClaim('base', 'claim-a'));
      const revise = (statement: string, extras: Record<string, unknown> = {}) =>
        send('claim', { ...hypothesisClaim('base', 'claim-a'), statement }, extras);

      const second = await revise('Revised once.');
      expect(second.isError).not.toBe(true);
      expect(text(second)).toContain(`revised\tclaim-a\tsupersedes ${first.manifest.artifactId}`);
      const third = await revise('Revised twice.', { supersedes: first.manifest.artifactId });
      expect(text(third)).toContain(`revised\tclaim-a\tsupersedes ${artifactOf(second)}`);
      const fourth = await revise('Revised by artifactId.', { artifactId: artifactOf(third) });
      expect(text(fourth)).toContain(`revised\tclaim-a\tsupersedes ${artifactOf(third)}`);
      expect(artifactOf(fourth)).not.toBe(artifactOf(third));

      const versions = (await service.snapshot(sessionId)).recordVersions('claim', 'claim-a');
      expect(versions.map((entry) => entry.status)).toEqual(['superseded', 'superseded', 'superseded', 'draft']);
      expect(versions.at(-1)?.supersedes).toBe(artifactOf(third));
      // Naming the head itself by supersedes is the plain case: nothing was replaced on the writer's behalf.
      const fifth = await revise('Revised plainly.', { supersedes: artifactOf(fourth) });
      expect(text(fifth)).not.toContain('revised\t');
    });

    it('accepts a record id, an artifactId or a content URI wherever a record is cited, pinning the current hash', async () => {
      const { service, sessionId, send, read, text, artifactOf } = setup();
      const world = await writeDraft(service, 'world_state', baselineWorld('base'));
      const claim = await writeDraft(service, 'claim', hypothesisClaim('base', 'claim-a'));
      const revised = await send('claim', { ...hypothesisClaim('base', 'claim-a'), statement: 'Revised.' });
      const head = artifactOf(revised);
      const challenge = (id: string, ref: string, expectedHash?: string) =>
        send('challenge', sampleChallenge({ challengeId: id, targetId: 'claim-a' }), {
          status: 'ready',
          sourceRefs: [{ artifactId: ref, ...(expectedHash ? { expectedHash } : {}) }],
        });
      const headRead = (await service.snapshot(sessionId)).record(head);
      for (const [id, ref] of [
        ['ch-id', 'claim-a'],
        ['ch-uri', claim.contentUri],
        ['ch-old', claim.manifest.artifactId],
      ] as const) {
        const result = await challenge(id, ref);
        expect(result.isError).not.toBe(true);
        expect(result.details).toMatchObject({
          manifest: { sourceRefs: [{ artifactId: head, expectedHash: headRead.contentHash }] },
        });
        expect(text(result)).toContain(`filled\tsourceRefs[0].expectedHash\t${headRead.contentHash}`);
      }
      // A hash the model gave that is not the cited version's is refused, not replaced.
      const wrong = await challenge('ch-wrong', 'claim-a', `sha256:${'0'.repeat(64)}`);
      expect(wrong.isError).toBe(true);
      expect(wrong.details).toMatchObject({ code: 'INVESTIGATION_HASH_MISMATCH' });
      // A WorldState named by its content URI binds the record to the WorldState id.
      const bound = await send('claim', hypothesisClaim('base', 'claim-b'), { worldStateId: world.contentUri });
      expect(bound.details).toMatchObject({ manifest: { worldStateId: 'base' } });
      // investigation_read takes the same three forms.
      for (const ref of ['claim-a', head, headRead.contentUri]) {
        expect((await read.execute('read', { artifactId: ref })).details).toMatchObject({ artifactId: head });
      }
      expect((await read.execute('read-uri', { artifactId: claim.contentUri })).details).toMatchObject({
        artifactId: claim.manifest.artifactId,
      });
      const unknown = await challenge('ch-none', 'no-such-record');
      expect(unknown.details).toMatchObject({ code: 'INVESTIGATION_REF_UNRESOLVED' });
      expect(text(unknown)).toContain('investigation_list');
    });

    it("fills an omitted mission from this turn's mission when the session has no records, and still refuses without one", async () => {
      const harness = createInvestigationHarness();
      const writeWith = (turnMission: 'debugger' | null) =>
        createInvestigationTools(harness.sessionId, { service: harness.service, turnMission: () => turnMission }).find(
          (tool) => tool.name === 'investigation_write',
        )!;
      const send = (turnMission: 'debugger' | null) =>
        writeWith(turnMission).execute('w', {
          kind: 'world_state',
          title: 'world',
          summary: 'world',
          record: baselineWorld('base'),
        });
      const text = (result: { content: Array<{ type: string; text?: string }> }) =>
        result.content.map((part) => part.text ?? '').join('\n');

      const unknown = await send(null);
      expect(unknown.isError).toBe(true);
      expect(text(unknown)).toContain('the session has no records yet');

      const filled = await send('debugger');
      expect(filled.isError).not.toBe(true);
      expect(filled.details).toMatchObject({ manifest: { mission: 'debugger' } });
      expect(text(filled)).toContain("filled\tmission\tdebugger (from this turn's mission)");
    });

    it('derives the mission, the sources of a ready record and its source level, and refuses what cannot be derived', async () => {
      const { service, resolver, send, text } = setup();
      // No record yet: nothing to derive the mission from, and the refusal lists the values.
      const empty = await send('world_state', baselineWorld('base'), { mission: undefined });
      expect(empty.isError).toBe(true);
      expect(text(empty)).toContain('debugger | analyzer | optimizer');
      await writeDraft(service, 'world_state', baselineWorld('base'));
      // The records it references, and the one mission the session holds, give the answer; the result says so.
      const claim = await send('claim', observedClaim('base', 'claim-a', []), { mission: undefined });
      expect(claim.details).toMatchObject({ manifest: { mission: 'debugger' } });
      expect(text(claim)).toContain('filled\tmission\tdebugger (from the records it references)');
      const second = await send('world_state', baselineWorld('other'), { mission: undefined });
      expect(text(second)).toContain('filled\tmission\tdebugger (every record in this session has it)');
      // A record that carries its own mission, and a session that holds two, leave nothing to guess.
      const note = seedNote(resolver);
      const analyzer = await send(
        'evidence',
        { ...evidenceOf('base', note, 'ev-an'), mission: 'analyzer' },
        { mission: undefined },
      );
      expect(text(analyzer)).toContain('filled\tmission\tanalyzer (from the record)');
      await writeDraft(service, 'world_state', baselineWorld('opt'), { mission: 'optimizer' });
      const mixed = await send('world_state', baselineWorld('third'), { mission: undefined });
      expect(mixed.isError).toBe(true);
      expect(text(mixed)).toContain('span debugger and analyzer and optimizer');

      // A ready Challenge cites the versions its body names when the model gave no sources.
      const target = (await service.snapshot('inv-session')).currentRecordVersion('claim', 'claim-a')!;
      const ready = await send('challenge', sampleChallenge({ targetId: 'claim-a' }), { status: 'ready' });
      expect(ready.isError).not.toBe(true);
      expect(ready.details).toMatchObject({
        manifest: { sourceRefs: [{ artifactId: target.artifactId, expectedHash: target.contentHash }] },
      });
      expect(text(ready)).toContain(`filled\tsourceRefs\t${target.artifactId} ${target.contentHash}`);
      // A ready record whose body names no record has nothing to cite, and the refusal says what to do.
      const bare = await send('world_state', baselineWorld('bare'), { status: 'ready' });
      expect(bare.details).toMatchObject({ code: 'INVESTIGATION_READY_DENIED' });
      expect(text(bare)).toContain('Cite the records it rests on in sourceRefs');

      // A projection's source level comes from the source Claim; a value that contradicts it is refused.
      const source = observedClaim('base', 'claim-src', []);
      await writeDraft(service, 'claim', source);
      const {
        sourceEpistemicStatus: _status,
        sourceVerificationLevel: _level,
        ...bareEntry
      } = projectClaim(source, 'claim-proj').compactProvenance![0]!;
      const projected = await send('claim', { ...projectClaim(source, 'claim-proj'), compactProvenance: [bareEntry] });
      expect(projected.isError).not.toBe(true);
      expect(text(projected)).toContain('sourceEpistemicStatus=observed, sourceVerificationLevel=observed');
      const contradicted = await send('claim', {
        ...projectClaim(source, 'claim-proj-2'),
        compactProvenance: [{ ...bareEntry, sourceEpistemicStatus: 'inferred' }],
      });
      expect(contradicted.details).toMatchObject({ code: 'INVESTIGATION_INVARIANT_VIOLATION' });
    });

    it('records Evidence that names no claimIds, which a Claim reaches through its own evidenceIds', async () => {
      const { service, resolver, send } = setup();
      await writeDraft(service, 'world_state', baselineWorld('base'));
      const note = seedNote(resolver);
      const { claimIds: _omitted, ...evidence } = evidenceOf('base', note, 'ev-1');
      const written = await send('evidence', evidence);
      expect(written.isError).not.toBe(true);
      expect(written.details).toMatchObject({ record: { evidenceId: 'ev-1', claimIds: [] } });
      const claim = await send('claim', observedClaim('base', 'claim-a', ['ev-1']), { status: 'ready' });
      expect(claim.isError).not.toBe(true);
    });
  });
});
