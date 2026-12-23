import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type ClaimRecord } from '@shared/types/renderdocInvestigation';
import { SESSION_ARTIFACT_ROOT_DIR } from '../sessions/artifacts/sessionArtifactContract';
import { toolToDefinition } from '../agent-runtime/agent/AgentTool';
import { toolValidator } from '../agent-runtime/core/ToolValidator';
import {
  SESSION_ID,
  baselineWorld,
  createInvestigationHarness,
  evidenceOf,
  exclusiveWorld,
  forceReadyEmptySourceRefs,
  hypothesisClaim,
  observedClaim,
  overwriteInvestigationManifest,
  overwriteInvestigationRecordBody,
  plantInvestigationRecord,
  projectClaim,
  recordedExperiment,
  sampleChallenge,
  sampleCheckpoint,
  sampleReport,
  seedNote,
  writeDraft,
  writeReadyReport,
} from '../testing/investigationTestFixtures';
import { readArtifactPage } from '../testing/readArtifactPage';
import { formatInvestigationContentHash } from './investigationHash';
import { InvestigationError } from './investigationErrors';
import { serializeInvestigationJson, sha256Prefixed } from './investigationHash';
import { parseVerifiedRecordBody, parseVerifiedRecordBodyOf } from './investigationReadIntegrity';
import { createInvestigationTools } from './InvestigationTools';
import type { InvestigationIndexEntry } from './investigationRecordKeys';

function indexPath(sessionPath: string): string {
  return path.join(sessionPath, SESSION_ARTIFACT_ROOT_DIR, 'investigation', 'index.json');
}

function toolErrorCode(result: { details?: unknown }): string | undefined {
  const details = result.details as { code?: string } | undefined;
  return details?.code;
}

describe('InvestigationArtifactService', { timeout: 15_000 }, () => {
  it('rejects a copied wrong evidence hash with a correction path and accepts the verified original', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    await writeDraft(service, 'world_state', baselineWorld('ws-hash-correction'));
    const evidence = evidenceOf('ws-hash-correction', note, 'ev-hash-correction');
    const wrong = `sha256:${'0'.repeat(65)}`;
    await expect(
      async () =>
        await writeDraft(service, 'evidence', { ...evidence, artifactRefs: [{ uri: note.uri, expectedHash: wrong }] }),
    ).rejects.toThrow(
      /INVESTIGATION_HASH_MISMATCH: content .*64 hexadecimal.*artifact_read.*omit expectedHash.*original source/,
    );
    expect((await service.snapshot(SESSION_ID)).list().some((item) => item.kind === 'evidence')).toBe(false);
    expect((await writeDraft(service, 'evidence', evidence)).record).toMatchObject({
      evidenceId: 'ev-hash-correction',
    });
  });

  it('rejects legacy contentHashes on write and preserves strict EvidenceRecord fields', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    await writeDraft(service, 'world_state', baselineWorld('ws-evidence-input'));
    const historical = { ...evidenceOf('ws-evidence-input', note, 'ev-historical'), contentHashes: [note.hash] };
    plantInvestigationRecord(resolver, {
      artifactId: 'art-historical',
      kind: 'evidence',
      recordType: 'EvidenceRecord',
      recordKey: historical.evidenceId,
      record: historical,
    });
    await expect(async () => (await service.snapshot(SESSION_ID)).record('art-historical')).rejects.toThrow(
      /INVESTIGATION_INDEX_CORRUPT[\s\S]*contentHashes/,
    );
    const clean = createInvestigationHarness();
    const cleanNote = seedNote(clean.resolver);
    await writeDraft(clean.service, 'world_state', baselineWorld('ws-evidence-input'));
    const packed = await writeDraft(clean.service, 'evidence_pack', {
      items: [evidenceOf('ws-evidence-input', cleanNote, 'ev-packed-input')],
    });
    expect(packed.record).toMatchObject({
      items: [{ artifactRefs: [{ expectedHash: cleanNote.hash }] }],
    });
    await expect(
      async () =>
        await writeDraft(clean.service, 'evidence_pack', {
          items: [
            { ...evidenceOf('ws-evidence-input', cleanNote, 'ev-packed-duplicate'), contentHashes: [cleanNote.hash] },
          ],
        }),
    ).rejects.toThrow(/INVESTIGATION_SCHEMA_INVALID/);
  });

  it('enforces S-RDC-01 on ready reports without silent write mutation or closure supersede rotation', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    await writeDraft(service, 'world_state', baselineWorld('ws-close-baseline'));
    const variant = await writeDraft(service, 'world_state', exclusiveWorld('ws-close-variant', true));
    expect(variant.record).toMatchObject({ validity: 'valid' });
    await writeDraft(service, 'world_state', baselineWorld('ws-close-restored'));
    await writeDraft(service, 'claim', hypothesisClaim('ws-close-baseline'));
    const variantEvidence = await writeDraft(
      service,
      'evidence',
      evidenceOf('ws-close-variant', note, 'ev-close-variant'),
    );
    const variantClaim = await writeDraft(
      service,
      'claim',
      observedClaim('ws-close-variant', 'claim-close-variant', ['ev-close-variant']),
    );
    await expect(
      async () =>
        await writeReadyReport(service, {
          mission: 'debugger',
          source: variantClaim,
          claimIds: ['claim-close-variant'],
          evidenceIds: ['ev-close-variant'],
        }),
    ).rejects.toThrow(/S-RDC-01/);
    const design = recordedExperiment({
      experimentId: 'exp-close',
      hypothesisClaimId: 'claim-hyp',
      baselineWorldStateId: 'ws-close-baseline',
      variantWorldStateId: 'ws-close-variant',
      restoredWorldStateId: 'ws-close-restored',
      verifyEvidenceIds: [],
      executed: false,
      baselineRestored: false,
      status: 'designed',
    });
    design.result = { summary: 'Not executed; planned state anchors only', accepted: false };
    const planned = await writeDraft(service, 'experiment', design);
    await writeDraft(service, 'evidence', evidenceOf('ws-close-restored', note, 'ev-close-restored'));
    await writeDraft(
      service,
      'experiment',
      {
        ...design,
        status: 'rolled_back',
        rollback: { executed: true, baselineRestored: true, verifyEvidenceIds: ['ev-close-restored'] },
      },
      { supersedes: planned.manifest.artifactId },
    );
    expect((await service.snapshot(SESSION_ID)).lookup().getEvidence('ev-close-variant')).toMatchObject({
      stale: false,
    });
    expect(variantEvidence.manifest.status).toBe('draft');
    expect(
      (
        await writeReadyReport(service, {
          mission: 'debugger',
          source: variantClaim,
          claimIds: ['claim-close-variant'],
          evidenceIds: ['ev-close-variant'],
          experimentIds: ['exp-close'],
        })
      ).manifest.status,
    ).toBe('ready');
  });

  it('archives a superseded false evidence claim without accepting it as current evidence', async () => {
    const { resolver, service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-corrected'));
    const unsupportedInput = {
      ...evidenceOf('ws-corrected', seedNote(resolver), 'ev-corrected'),
      artifactRefs: [],
    };
    const unsupported = unsupportedInput;
    plantInvestigationRecord(resolver, {
      artifactId: 'art-unsupported-evidence',
      kind: 'evidence',
      recordType: 'EvidenceRecord',
      recordKey: unsupported.evidenceId,
      record: unsupported,
    });
    await expect(async () => (await service.snapshot(SESSION_ID)).list()).rejects.toThrow(
      /INVESTIGATION_REF_UNRESOLVED/,
    );

    const correction = await writeDraft(
      service,
      'evidence',
      {
        ...unsupportedInput,
        epistemicStatus: 'unknown',
        strength: 'weak',
        stale: true,
      },
      { supersedes: 'art-unsupported-evidence' },
    );
    expect((await service.snapshot(SESSION_ID)).record('art-unsupported-evidence').manifest.status).toBe('superseded');
    expect((await service.snapshot(SESSION_ID)).lookup().getEvidence('ev-corrected')).toMatchObject({
      epistemicStatus: 'unknown',
      strength: 'weak',
      stale: true,
    });
    expect(
      (await service.snapshot(SESSION_ID))
        .graphRecords()
        .filter((item) => item.manifest.kind === 'evidence')
        .map((item) => item.manifest.artifactId),
    ).toEqual(['art-unsupported-evidence', correction.manifest.artifactId]);

    overwriteInvestigationRecordBody(resolver, 'art-unsupported-evidence', { ...unsupported, summary: 'tampered' });
    await expect(async () => (await service.snapshot(SESSION_ID)).graphRecords()).rejects.toThrow(
      /INVESTIGATION_HASH_MISMATCH|INVESTIGATION_INDEX_CORRUPT/,
    );
  });
  it('supersedes the previous manifest on version update', async () => {
    const { service } = createInvestigationHarness();
    const first = await writeDraft(service, 'world_state', baselineWorld('ws-initial'));
    const second = await service.writeRecord(SESSION_ID, () => ({
      kind: 'world_state',
      mission: 'debugger',
      title: 'v2',
      summary: 'replaced',
      record: baselineWorld('ws-initial'),
      supersedes: first.manifest.artifactId,
      status: 'draft',
    }));
    expect(second.supersededArtifactId).toBe(first.manifest.artifactId);
    expect(second.manifest.supersedes).toBe(first.manifest.artifactId);
    expect((await service.snapshot(SESSION_ID)).record(first.manifest.artifactId).manifest.status).toBe('superseded');
    expect((await service.snapshot(SESSION_ID)).list().map((entry) => entry.status)).toEqual(['superseded', 'draft']);
  });

  it('stales evidence when a replacement WorldState has a new logical id', async () => {
    const { resolver, service } = createInvestigationHarness();
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-old'));
    const evidence = await writeDraft(service, 'evidence', evidenceOf('ws-old', seedNote(resolver), 'ev-old'), {
      status: 'ready',
      sourceRefs: [{ artifactId: world.manifest.artifactId, expectedHash: world.contentHash }],
    });
    const claim = await writeDraft(service, 'claim', observedClaim('ws-old', 'claim-old', ['ev-old']), {
      status: 'ready',
      sourceRefs: [{ artifactId: evidence.manifest.artifactId, expectedHash: evidence.contentHash }],
    });

    await writeDraft(service, 'world_state', baselineWorld('ws-new'), {
      supersedes: world.manifest.artifactId,
    });

    expect((await service.snapshot(SESSION_ID)).record(evidence.manifest.artifactId)).toMatchObject({
      manifest: { status: 'stale' },
      record: { stale: true, worldStateId: 'ws-old' },
    });
    expect((await service.snapshot(SESSION_ID)).record(claim.manifest.artifactId).manifest.status).toBe('stale');
    expect((await service.snapshot(SESSION_ID)).list().map((entry) => entry.status)).toEqual([
      'superseded',
      'stale',
      'stale',
      'draft',
    ]);
    await expect(
      async () => await writeDraft(service, 'evidence', evidenceOf('ws-old', seedNote(resolver), 'ev-new')),
    ).rejects.toThrow(/worldStateId ws-old is not resolvable/);
  });

  it('repairs an older supersede transaction that left ready evidence bound to the retired id', async () => {
    const { resolver, service } = createInvestigationHarness();
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-retired'));
    const evidence = await writeDraft(service, 'evidence', evidenceOf('ws-retired', seedNote(resolver), 'ev-retired'), {
      status: 'ready',
      sourceRefs: [{ artifactId: world.manifest.artifactId, expectedHash: world.contentHash }],
    });
    const replacement = await writeDraft(service, 'world_state', baselineWorld('ws-current'));
    overwriteInvestigationManifest(resolver, world.manifest.artifactId, { status: 'superseded' });
    overwriteInvestigationManifest(resolver, replacement.manifest.artifactId, {
      supersedes: world.manifest.artifactId,
    });
    const indexUri = 'session://investigation/index.json';
    const index = JSON.parse(readArtifactPage(resolver, SESSION_ID, indexUri).text ?? '{}') as {
      artifacts: Array<{ artifactId: string; status: string; supersedes?: string }>;
    };
    index.artifacts.find((item) => item.artifactId === world.manifest.artifactId)!.status = 'superseded';
    index.artifacts.find((item) => item.artifactId === replacement.manifest.artifactId)!.supersedes =
      world.manifest.artifactId;
    resolver.write(SESSION_ID, indexUri, serializeInvestigationJson(index), { mimeType: 'application/json' });

    const projected = (await service.snapshot(SESSION_ID)).projection();
    const projectedEvidence = projected.artifacts.find((item) => item.artifactId === evidence.manifest.artifactId);
    expect(projected.storeDegraded).toBe(false);
    expect(projectedEvidence?.status).toBe('stale');
    expect(projectedEvidence?.contentHash).not.toBe(evidence.contentHash);
    expect(
      (await service.snapshot(SESSION_ID)).list().find((item) => item.artifactId === evidence.manifest.artifactId)
        ?.status,
    ).toBe('stale');
    expect(
      (await service.snapshot(SESSION_ID)).record(evidence.manifest.artifactId, projectedEvidence?.contentHash),
    ).toMatchObject({
      manifest: { status: 'stale' },
      record: { stale: true, worldStateId: 'ws-retired' },
    });
  });

  it('rejects opaque provider payloads and missing session', async () => {
    const { service } = createInvestigationHarness();
    await expect(
      async () =>
        await writeDraft(service, 'world_state', {
          ...baselineWorld(),
          opaqueProviderPayload: { raw: true },
        }),
    ).rejects.toThrow(/INVESTIGATION_OPAQUE_PAYLOAD_DENIED|INVESTIGATION_SCHEMA_INVALID/);
    await expect(
      async () =>
        await service.writeRecord(null, () => ({
          kind: 'world_state',
          mission: 'debugger',
          title: 'no session',
          summary: 'no session',
          record: baselineWorld(),
        })),
    ).rejects.toThrow(InvestigationError);
  });

  it('lists and reads through tools without silent downgrade', async () => {
    const { service } = createInvestigationHarness();
    const written = await writeDraft(service, 'world_state', baselineWorld());
    const tools = Object.fromEntries(
      createInvestigationTools(SESSION_ID, { service }).map((tool) => [tool.name, tool]),
    );
    const listed = await tools.investigation_list.execute('c1', {});
    expect(listed.isError).not.toBe(true);
    expect(listed.details).toMatchObject({ count: 1 });
    const read = await tools.investigation_read.execute('c2', {
      artifactId: written.manifest.artifactId,
      expectedHash: written.contentHash,
    });
    expect(read.isError).not.toBe(true);
    expect(read.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining(`"contentRef":"${written.contentUri}"`) }),
      ]),
    );
    expect(read.details).toMatchObject({ contentUri: written.contentUri, contentHash: written.contentHash });
    expect(listed.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: expect.stringContaining(
            `"contentUri":"${written.contentUri}","contentHash":"${written.contentHash}","supersedes":null`,
          ),
        }),
      ]),
    );
    const filtered = await tools.investigation_list.execute('list-filtered', { kind: 'world_state', status: 'draft' });
    expect(filtered.details).toMatchObject({ count: 1 });
    const allStatuses = await tools.investigation_list.execute('list-all-statuses', {
      kind: 'world_state',
      status: 'any',
    });
    expect(allStatuses.details).toMatchObject({ count: 1 });
    const allKinds = await tools.investigation_list.execute('list-all-kinds', { kind: 'any', status: 'draft' });
    expect(allKinds.details).toMatchObject({ count: 1 });
    const invalidStatus = await tools.investigation_list.execute('list-invalid-status', {
      kind: 'world_state',
      status: 'unknown',
    });
    expect(invalidStatus.isError).toBe(true);
    expect(toolErrorCode(invalidStatus)).toBe('INVESTIGATION_SCHEMA_INVALID');
    expect(invalidStatus.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining('use "any" or omit status to include all statuses') }),
      ]),
    );
    const invalidKind = await tools.investigation_list.execute('list-invalid-kind', { kind: 'unknown' });
    expect(invalidKind.isError).toBe(true);
    expect(toolErrorCode(invalidKind)).toBe('INVESTIGATION_KIND_UNKNOWN');
    expect(tools.investigation_list.parameters).toMatchObject({
      properties: {
        kind: { enum: expect.arrayContaining(['any', 'world_state', 'report']) },
        status: { enum: expect.arrayContaining(['any', 'draft', 'ready']) },
      },
    });
    const failed = await tools.investigation_write.execute('c3', {
      kind: 'claim',
      mission: 'debugger',
      title: 'bad',
      summary: 'bad',
      record: hypothesisClaim('missing-world'),
      status: 'ready',
    });
    expect(failed.isError).toBe(true);
    expect(String(failed.content[0] && 'text' in failed.content[0] ? failed.content[0].text : '')).toMatch(
      /INVESTIGATION_REF_UNRESOLVED|INVESTIGATION_READY_DENIED/,
    );
    expect(formatInvestigationContentHash(written.contentHash.replace(/^sha256:/, ''))).toBe(written.contentHash);
  });

  it('distinguishes a written evidence record key from its artifact identity for reports', async () => {
    const { resolver, service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-report-evidence'));
    const note = seedNote(resolver);
    const tools = Object.fromEntries(
      createInvestigationTools(SESSION_ID, { service }).map((tool) => [tool.name, tool]),
    );
    const written = await tools.investigation_write.execute('write-evidence', {
      kind: 'evidence',
      mission: 'debugger',
      title: 'observation',
      summary: 'observation',
      record: evidenceOf('ws-report-evidence', note, 'ev-report-evidence'),
    });
    expect(written.isError).not.toBe(true);
    expect(
      (written.details as { record: { artifactRefs: Array<{ uri: string; expectedHash: string }> } }).record
        .artifactRefs,
    ).toEqual([{ uri: note.uri, expectedHash: note.hash }]);
    expect(written.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining('recordKey=ev-report-evidence') }),
      ]),
    );
    const artifactId = (written.details as { manifest: { artifactId: string } }).manifest.artifactId;
    const rejected = await tools.investigation_write.execute('bad-report', {
      kind: 'report',
      mission: 'debugger',
      title: 'report',
      summary: 'report',
      record: sampleReport({ claimIds: [], evidenceIds: [artifactId] }),
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringMatching(/EvidenceRecord\.evidenceId.*not artifactId/) }),
      ]),
    );
    const corrected = await tools.investigation_write.execute('correct-report', {
      kind: 'report',
      mission: 'debugger',
      title: 'report',
      summary: 'report',
      record: sampleReport({ claimIds: [], evidenceIds: ['ev-report-evidence'] }),
    });
    expect(corrected.isError).not.toBe(true);
  });

  it('lets investigation_write record bodies pass ToolValidator as an opaque object', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    await writeDraft(service, 'world_state', baselineWorld());
    const tools = createInvestigationTools(SESSION_ID, { service });
    const writeTool = tools.find((tool) => tool.name === 'investigation_write');
    expect(writeTool).toBeDefined();
    const args = toolValidator.validate(toolToDefinition(writeTool!), {
      kind: 'evidence',
      mission: 'debugger',
      title: 'observed compare',
      summary: 'Before/after color mismatch',
      record: evidenceOf('ws-baseline', note),
    });
    expect(args.record).toMatchObject({ evidenceId: 'ev-1', worldStateId: 'ws-baseline' });
  });

  it('exposes the exact per-kind record input shape before writing', async () => {
    const schemaTool = createInvestigationTools(SESSION_ID).find((tool) => tool.name === 'investigation_schema')!;
    const world = await schemaTool.execute('world', { kind: 'world_state' });
    const evidence = await schemaTool.execute('evidence', { kind: 'evidence' });
    const evidencePack = await schemaTool.execute('evidence-pack', { kind: 'evidence_pack' });
    const claimSet = await schemaTool.execute('claim-set', { kind: 'claim_set' });
    const report = await schemaTool.execute('report', { kind: 'report' });
    expect(world.isError).not.toBe(true);
    expect(evidence.isError).not.toBe(true);
    expect(claimSet.isError).not.toBe(true);
    expect(report.isError).not.toBe(true);
    const worldSchema = (world.details as { schema: { required: string[]; properties: Record<string, unknown> } })
      .schema;
    const evidenceSchema = (evidence.details as { schema: { required: string[]; properties: Record<string, unknown> } })
      .schema;
    expect(worldSchema.required).toContain('worldStateId');
    expect(worldSchema.properties.replay).toBeDefined();
    expect(evidenceSchema.required).toContain('evidenceId');
    expect(evidenceSchema.properties.observationKind).toMatchObject({
      enum: expect.arrayContaining(['pixel_history']),
    });
    expect(evidenceSchema.properties.contentHashes).toBeUndefined();
    const packSchema = (
      evidencePack.details as { schema: { properties: { items: { items: { properties: Record<string, unknown> } } } } }
    ).schema;
    expect(packSchema.properties.items.items.properties.contentHashes).toBeUndefined();
    expect((evidence.details as { recordIdPolicy: string }).recordIdPolicy).toContain('artifactRefs URI');
    expect((world.details as { nextStep: string }).nextStep).toContain(
      'investigation_read retrieves an existing record',
    );
    expect((world.details as { nextStep: string }).nextStep).not.toContain('tool_search');
    expect((world.details as { recordIdPolicy: string }).recordIdPolicy).toContain('write unknown and the host fills');
    expect((claimSet.details as { recordIdPolicy: string }).recordIdPolicy).toContain('define ClaimRecords');
    const schemaContent = world.content[0];
    expect(schemaContent?.type).toBe('text');
    if (schemaContent?.type !== 'text') throw new Error('investigation_schema did not return text');
    expect(JSON.parse(schemaContent.text).nextStep).toContain('investigation_list enumerates records');
    const claimSetContent = claimSet.content[0];
    expect(claimSetContent?.type).toBe('text');
    if (claimSetContent?.type !== 'text') throw new Error('claim_set schema did not return text');
    const claimSetSchema = JSON.parse(claimSetContent.text);
    expect(claimSetSchema.recordIdPolicy).toContain('retain the IDs of continuing claims');
    expect(claimSetSchema.schema.properties.items.items.properties.projectionKind.description).toContain(
      'original Claim',
    );
    expect(claimSetSchema.schema.properties.items.items.properties.compactProvenance.description).toContain(
      'original Claim',
    );
    const reportSchema = (report.details as { schema: { properties: Record<string, unknown> } }).schema;
    expect(JSON.stringify(reportSchema.properties.claimIds)).toContain('ClaimRecord.claimId');
    expect(JSON.stringify(reportSchema.properties.evidenceIds)).toContain('EvidenceRecord.evidenceId');
    expect(JSON.stringify(reportSchema.properties.reportContract)).toContain(
      'exactly verified, conclusive or complete',
    );
    expect((await schemaTool.execute('invalid', { kind: 'not_a_kind' })).isError).toBe(true);
  });

  it('allows omitting optional projection fields on original Claims while rejecting unproven projections', async () => {
    const { service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-original-claim'));
    const write = createInvestigationTools(SESSION_ID, { service }).find(
      (tool) => tool.name === 'investigation_write',
    )!;
    const original = observedClaim('ws-original-claim', 'claim-original');
    const omitted: Partial<ClaimRecord> = { ...original };
    delete omitted.projectionKind;
    delete omitted.compactProvenance;
    const args = {
      kind: 'claim_set',
      mission: 'analyzer',
      title: 'Architecture Model',
      summary: 'Observed structure',
    };
    const projected = await write.execute('empty-projection', {
      ...args,
      record: { items: [{ ...original, projectionKind: 'compact', compactProvenance: [] }] },
    });
    expect(projected.isError).toBe(true);
    expect(JSON.stringify(projected.content)).toContain('may omit or use null for both');
    expect((await service.snapshot(SESSION_ID)).list().some((item) => item.kind === 'claim_set')).toBe(false);
    const savedOmitted = await write.execute('omitted-original', { ...args, record: { items: [omitted] } });
    expect(savedOmitted.isError).not.toBe(true);
    expect(savedOmitted.details).toMatchObject({ ok: true });
  });

  it('finds report sources inside a current ClaimSet even when no standalone Claim artifact matches', async () => {
    const { resolver, service } = createInvestigationHarness();
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-model'));
    await writeDraft(service, 'evidence', evidenceOf('ws-model', seedNote(resolver)));
    const claim = observedClaim('ws-model', 'claim-model');
    const model = await writeDraft(
      service,
      'claim_set',
      { items: [claim] },
      {
        mission: 'analyzer',
        status: 'ready',
        sourceRefs: [{ artifactId: world.manifest.artifactId, expectedHash: world.contentHash }],
      },
    );
    const list = createInvestigationTools(SESSION_ID, { service }).find((tool) => tool.name === 'investigation_list')!;
    const filtered = await list.execute('standalone-claims', { kind: 'claim', status: 'any' });
    expect(filtered.details).toMatchObject({ count: 0 });
    expect(JSON.stringify(filtered.content)).toContain('No Investigation artifacts match the requested filters');
    expect(JSON.stringify(filtered.content)).toContain('ClaimSet items');
    await expect(
      async () => await writeReadyReport(service, { mission: 'analyzer', source: model, claimIds: [] }),
    ).rejects.toThrow(/claimIds|ClaimSet item/);
    const report = await writeReadyReport(service, {
      mission: 'analyzer',
      source: model,
      claimIds: [claim.claimId],
    });
    expect(report.manifest.status).toBe('ready');
    expect((await service.snapshot(SESSION_ID)).lookup().getClaim(claim.claimId)).toMatchObject(claim);
  });

  it('records an explicitly unmeasured debugger benchmark without weakening optimizer baselines', async () => {
    const { service } = createInvestigationHarness();
    const world = {
      ...baselineWorld('ws-unmeasured'),
      benchmark: { status: 'not_measured' as const, reason: 'No timing run in this capture investigation' },
    };
    const written = await writeDraft(service, 'world_state', world);
    expect((await service.snapshot(SESSION_ID)).record(written.manifest.artifactId).record).toMatchObject(world);
    // Only the baseline an Optimizer experiment stands on must carry measured settings.
    expect(
      (await writeDraft(service, 'world_state', { ...world, worldStateId: 'ws-optimizer' }, { mission: 'optimizer' }))
        .record,
    ).toMatchObject({ worldStateId: 'ws-optimizer' });
    await writeDraft(service, 'world_state', exclusiveWorld('ws-opt-variant'));
    await writeDraft(service, 'world_state', baselineWorld('ws-opt-restored'));
    await writeDraft(service, 'claim', hypothesisClaim('ws-optimizer', 'claim-opt'));
    const design = recordedExperiment({
      hypothesisClaimId: 'claim-opt',
      baselineWorldStateId: 'ws-optimizer',
      variantWorldStateId: 'ws-opt-variant',
      restoredWorldStateId: 'ws-opt-restored',
      verifyEvidenceIds: [],
      status: 'designed',
      executed: false,
      baselineRestored: false,
    });
    await expect(async () => await writeDraft(service, 'experiment', design, { mission: 'optimizer' })).rejects.toThrow(
      /Optimizer experiment exp-1 needs a baseline WorldState with measured benchmark settings.*ws-optimizer/,
    );
    expect((await writeDraft(service, 'experiment', design, { mission: 'debugger' })).record).toMatchObject({
      experimentId: 'exp-1',
    });
    await expect(
      async () =>
        await writeDraft(service, 'world_state', {
          ...world,
          worldStateId: 'ws-invalid',
          benchmark: { status: 'not_measured' },
        }),
    ).rejects.toThrow(/INVESTIGATION_SCHEMA_INVALID/);
    // A replayed frame has no presentation: an optimizer baseline may state vsync as unverified, with its reason.
    const replayed = {
      ...baselineWorld('ws-replayed'),
      benchmark: {
        warmup: 3,
        resolution: '1920x1080',
        vsync: { status: 'unverified' as const, reason: 'GPU-timed replay of a captured frame does not present.' },
        samplingProtocol: 'median-of-5',
      },
    };
    expect((await writeDraft(service, 'world_state', replayed, { mission: 'optimizer' })).record).toMatchObject(
      replayed,
    );
  });

  it('names the record that holds a clashing id, its kind, artifactId and status', async () => {
    const { service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld());
    const set = await writeDraft(service, 'claim_set', { items: [hypothesisClaim('ws-baseline', 'cl-held')] });
    let message = '';
    try {
      await writeDraft(service, 'claim', hypothesisClaim('ws-baseline', 'cl-held'));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain(
      `record id cl-held already exists in claim_set ${set.manifest.artifactId} (status draft); write the revision with supersedes ${set.manifest.artifactId}`,
    );
  });

  it('lets a report cite an existing claimId without superseding the source claim', async () => {
    const { service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld());
    await writeDraft(service, 'claim', observedClaim('ws-baseline', 'cl-cite'));
    const report = await writeDraft(
      service,
      'report',
      sampleReport({
        claimIds: ['cl-cite'],
      }),
      { title: 'cite', summary: 'cite' },
    );
    expect(report.manifest.supersedes).toBeUndefined();
    expect((await service.snapshot(SESSION_ID)).lookup().getClaim('cl-cite')).toMatchObject({ claimId: 'cl-cite' });
  });

  it('P1-1 treats unresolvable verifyEvidence as isolation failure', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    await writeDraft(service, 'world_state', baselineWorld('ws-a'));
    await writeDraft(service, 'world_state', exclusiveWorld('ws-b'));
    await writeDraft(service, 'world_state', baselineWorld('ws-c'));
    await writeDraft(service, 'claim', hypothesisClaim('ws-a'));
    await writeDraft(service, 'evidence', evidenceOf('ws-c', note, 'ev-real'));
    plantInvestigationRecord(resolver, {
      artifactId: 'art-exp-fake',
      kind: 'experiment',
      recordType: 'ExperimentRecord',
      recordKey: 'exp-planted',
      record: recordedExperiment({
        experimentId: 'exp-planted',
        hypothesisClaimId: 'claim-hyp',
        baselineWorldStateId: 'ws-a',
        variantWorldStateId: 'ws-dirty-iso',
        restoredWorldStateId: 'ws-c',
        verifyEvidenceIds: ['ev-ghost'],
      }),
    });
    const polluted = await writeDraft(service, 'world_state', {
      ...exclusiveWorld('ws-dirty-iso', true),
      validity: 'polluted',
    });
    expect(polluted.record).toMatchObject({ validity: 'polluted' });
    await expect(
      async () =>
        await writeDraft(
          service,
          'experiment',
          recordedExperiment({
            experimentId: 'exp-write-fail',
            hypothesisClaimId: 'claim-hyp',
            baselineWorldStateId: 'ws-a',
            variantWorldStateId: 'ws-b',
            restoredWorldStateId: 'ws-c',
            verifyEvidenceIds: ['ev-ghost'],
          }),
        ),
    ).rejects.toThrow(InvestigationError);
  });

  it('P1-2 / P1-3 run full invariants on packs, claim sets, and reports', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    const world = await writeDraft(service, 'world_state', baselineWorld());
    await writeDraft(service, 'claim', observedClaim('ws-baseline'));
    const evidence = await writeDraft(service, 'evidence', evidenceOf('ws-baseline', note, 'ev-pack'));
    expect(
      (await writeDraft(service, 'evidence_pack', { items: [evidenceOf('ws-baseline', note, 'ev-pack-item')] }))
        .manifest.kind,
    ).toBe('evidence_pack');
    expect(
      (await writeDraft(service, 'claim_set', { items: [hypothesisClaim('ws-baseline', 'claim-set-1')] })).manifest
        .kind,
    ).toBe('claim_set');
    expect(
      (
        await writeDraft(
          service,
          'report',
          sampleReport({
            claimIds: ['claim-obs'],
            evidenceIds: ['ev-pack'],
          }),
        )
      ).manifest.kind,
    ).toBe('report');
    await expect(
      async () =>
        await writeDraft(service, 'evidence_pack', {
          items: [evidenceOf('ws-missing', note, 'ev-bad-pack')],
        }),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED|S-STATE-01/);
    await expect(
      async () =>
        await writeDraft(service, 'claim_set', {
          items: [hypothesisClaim('ws-missing', 'claim-bad-set')],
        }),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
    await expect(
      async () =>
        await writeDraft(
          service,
          'report',
          sampleReport({
            claimIds: ['claim-missing-ref'],
          }),
        ),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
    await expect(
      async () =>
        await writeDraft(
          service,
          'report',
          sampleReport({
            claimIds: ['claim-obs'],
            evidenceIds: ['ev-ghost'],
          }),
        ),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
    await expect(
      async () =>
        await writeDraft(
          service,
          'report',
          sampleReport({
            claimIds: ['claim-obs'],
            evidenceIds: ['ev-pack'],
            experimentIds: ['exp-ghost'],
          }),
        ),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
    await expect(
      async () =>
        await writeDraft(service, 'claim', {
          ...observedClaim('ws-baseline', 'claim-no-prov'),
          projectionKind: 'report',
          compactProvenance: [],
        }),
    ).rejects.toThrow(/S-CLAIM-01|compactProvenance/);
    await expect(
      async () =>
        await service.writeRecord(SESSION_ID, () => ({
          kind: 'report',
          mission: 'debugger',
          title: 'ready denied',
          summary: 'empty claimIds',
          record: sampleReport({
            claimIds: [],
          }),
          sourceRefs: [{ artifactId: world.manifest.artifactId, expectedHash: world.contentHash }],
          status: 'ready',
        })),
    ).rejects.toThrow(/S-CLAIM-01|claimIds|INVESTIGATION_READY_DENIED|INVESTIGATION_INVARIANT/);
    expect(evidence.manifest.kind).toBe('evidence');
  });

  it('rejects report write when input.mission does not match InvestigationReport.mission', async () => {
    const { service } = createInvestigationHarness();
    let thrown: unknown;
    try {
      await service.writeRecord(SESSION_ID, () => ({
        kind: 'report',
        mission: 'debugger',
        title: 'mission mismatch',
        summary: 'input debugger vs body analyzer',
        record: sampleReport({
          mission: 'analyzer',
          claimIds: [],
        }),
      }));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(InvestigationError);
    expect((thrown as InvestigationError).code).toBe('INVESTIGATION_INVARIANT_VIOLATION');
  });

  it('P1-4 syncs manifest hash when evidence becomes stale and fail-closes on drift', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-stale-src'));
    const evidence = await writeDraft(service, 'evidence', evidenceOf('ws-stale-src', note, 'ev-pre'));
    const polluted = await writeDraft(
      service,
      'world_state',
      {
        ...exclusiveWorld('ws-stale-src', true),
        replay: { adapter: 'vk', driver: 'adreno', device: 'device-0' },
        validity: 'polluted',
      },
      { supersedes: world.manifest.artifactId },
    );
    expect(polluted.record).toMatchObject({ validity: 'polluted' });
    const reread = (await service.snapshot(SESSION_ID)).record(evidence.manifest.artifactId);
    expect(reread.record).toMatchObject({ stale: true });
    expect(reread.manifest.status).toBe('stale');
    expect(reread.manifest.contentHash).toBe(reread.contentHash);
    const listed = (await service.snapshot(SESSION_ID))
      .list()
      .find((entry) => entry.artifactId === evidence.manifest.artifactId);
    expect(listed?.contentHash).toBe(reread.contentHash);
    expect(listed?.status).toBe('stale');
    resolver.write(
      SESSION_ID,
      reread.contentUri,
      serializeInvestigationJson({ ...reread.record, summary: 'tampered' }),
      { mimeType: 'application/json' },
    );
    await expect(async () => (await service.snapshot(SESSION_ID)).record(evidence.manifest.artifactId)).rejects.toThrow(
      /INVESTIGATION_HASH_MISMATCH/,
    );
  });

  it('P1-5 fail-closes on missing or corrupt index', async () => {
    const { sessionPath, service } = createInvestigationHarness();
    expect((await service.snapshot(SESSION_ID)).list()).toEqual([]);
    await writeDraft(service, 'world_state', baselineWorld('ws-idx'));
    writeFileSync(indexPath(sessionPath), '{not-json', 'utf8');
    await expect(async () => (await service.snapshot(SESSION_ID)).list()).rejects.toThrow(
      /INVESTIGATION_INDEX_CORRUPT/,
    );
    await expect(async () => await writeDraft(service, 'world_state', baselineWorld('ws-idx-2'))).rejects.toThrow(
      /INVESTIGATION_INDEX_CORRUPT/,
    );

    const fresh = createInvestigationHarness();
    await writeDraft(fresh.service, 'world_state', baselineWorld('ws-gone'));
    unlinkSync(indexPath(fresh.sessionPath));
    await expect(async () => (await fresh.service.snapshot(SESSION_ID)).list()).rejects.toThrow(
      /INVESTIGATION_INDEX_MISSING/,
    );
    await expect(
      async () => await writeDraft(fresh.service, 'world_state', baselineWorld('ws-gone-2')),
    ).rejects.toThrow(/INVESTIGATION_INDEX_MISSING/);
  });

  it('P1-6 tools always return a typed code and reject illegal status', async () => {
    const { service } = createInvestigationHarness();
    const tools = Object.fromEntries(
      createInvestigationTools(SESSION_ID, { service }).map((tool) => [tool.name, tool]),
    );
    const illegal = await tools.investigation_write.execute('c-status', {
      kind: 'world_state',
      mission: 'debugger',
      title: 'illegal status',
      summary: 'must fail closed',
      record: baselineWorld('ws-status'),
      status: 'published',
    });
    expect(illegal.isError).toBe(true);
    expect(illegal.details).toMatchObject({ ok: false, code: 'INVESTIGATION_SCHEMA_INVALID' });
    expect(toolErrorCode(illegal)).toBe('INVESTIGATION_SCHEMA_INVALID');
    const schema = await tools.investigation_write.execute('c-schema', {
      kind: 'claim',
      mission: 'debugger',
      title: 'bad schema',
      summary: 'zod',
      record: { claimId: 'broken' },
    });
    expect(schema.isError).toBe(true);
    expect(schema.details).toMatchObject({ ok: false, code: 'INVESTIGATION_SCHEMA_INVALID' });
    expect(toolErrorCode(schema)).toBe('INVESTIGATION_SCHEMA_INVALID');
    const omitted = await tools.investigation_write.execute('c-omit', {
      kind: 'world_state',
      mission: 'debugger',
      title: 'default draft',
      summary: 'omitted status',
      record: baselineWorld('ws-omit'),
    });
    expect(omitted.isError).not.toBe(true);
    expect(omitted.details).toMatchObject({ ok: true });
    expect((omitted.details as { manifest: { status: string } }).manifest.status).toBe('draft');
  });

  it('P1-7 rejects duplicate artifact and record ids unless superseding', async () => {
    const { service } = createInvestigationHarness();
    const first = await writeDraft(service, 'world_state', baselineWorld('ws-dup'), { artifactId: 'art-stable' });
    await expect(
      async () => await writeDraft(service, 'world_state', baselineWorld('ws-other'), { artifactId: 'art-stable' }),
    ).rejects.toThrow(/INVESTIGATION_DUPLICATE_ID/);
    await expect(async () => await writeDraft(service, 'world_state', baselineWorld('ws-dup'))).rejects.toThrow(
      /INVESTIGATION_DUPLICATE_ID/,
    );
    const versioned = await writeDraft(service, 'world_state', baselineWorld('ws-dup'), {
      supersedes: first.manifest.artifactId,
    });
    expect(versioned.supersededArtifactId).toBe(first.manifest.artifactId);
    expect((await service.snapshot(SESSION_ID)).record(first.manifest.artifactId).manifest.status).toBe('superseded');
  });

  it('P1-1 historical record ids require supersedes of the owner chain', async () => {
    const { service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-hist'));
    const first = await writeDraft(service, 'claim', observedClaim('ws-hist', 'claim-C1'));
    const second = await writeDraft(service, 'claim', observedClaim('ws-hist', 'claim-C1'), {
      supersedes: first.manifest.artifactId,
    });
    expect((await service.snapshot(SESSION_ID)).record(first.manifest.artifactId).manifest.status).toBe('superseded');
    await expect(async () => await writeDraft(service, 'claim', observedClaim('ws-hist', 'claim-C1'))).rejects.toThrow(
      /INVESTIGATION_DUPLICATE_ID/,
    );
    const third = await writeDraft(service, 'claim', observedClaim('ws-hist', 'claim-C1'), {
      supersedes: second.manifest.artifactId,
    });
    expect(third.supersededArtifactId).toBe(second.manifest.artifactId);
    expect((await service.snapshot(SESSION_ID)).lookup().getClaim('claim-C1')).toMatchObject({ claimId: 'claim-C1' });
  });

  it('explains that ClaimSet items cannot reuse standalone Claim ids', async () => {
    const { service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-claims'));
    await writeDraft(service, 'claim', hypothesisClaim('ws-claims', 'claim-existing'));
    await expect(
      async () =>
        await writeDraft(service, 'claim_set', {
          items: [hypothesisClaim('ws-claims', 'claim-existing')],
        }),
    ).rejects.toThrow(/ClaimSet\.items define new Claims and cannot repeat IDs from previously written Claims/);
  });

  it('resolves ClaimSet sibling links atomically while rejecting missing or self links', async () => {
    const { service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-matrix'));
    const first = { ...hypothesisClaim('ws-matrix', 'claim-matrix-a'), contradicts: ['claim-matrix-b'] };
    const second = { ...hypothesisClaim('ws-matrix', 'claim-matrix-b'), contradicts: ['claim-matrix-a'] };
    const set = await writeDraft(service, 'claim_set', { items: [first, second] });
    expect(set.manifest.kind).toBe('claim_set');
    expect((await service.snapshot(SESSION_ID)).lookup().getClaim('claim-matrix-a')).toMatchObject({
      contradicts: ['claim-matrix-b'],
    });
    await expect(
      async () =>
        await writeDraft(service, 'claim_set', {
          items: [{ ...hypothesisClaim('ws-matrix', 'claim-missing-ref'), contradicts: ['claim-absent'] }],
        }),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
    await expect(
      async () =>
        await writeDraft(service, 'claim_set', {
          items: [{ ...hypothesisClaim('ws-matrix', 'claim-self-ref'), contradicts: ['claim-self-ref'] }],
        }),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
  });

  it('stales an old experiment and its challenge when a ClaimSet replaces its hypothesis ID', async () => {
    const { service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-retired-claim'));
    const oldSet = await writeDraft(service, 'claim_set', {
      items: [hypothesisClaim('ws-retired-claim', 'claim-retired')],
    });
    const experiment = await writeDraft(
      service,
      'experiment',
      recordedExperiment({
        experimentId: 'exp-retired-claim',
        hypothesisClaimId: 'claim-retired',
        baselineWorldStateId: 'ws-retired-claim',
        variantWorldStateId: 'ws-retired-claim',
        restoredWorldStateId: 'ws-retired-claim',
        verifyEvidenceIds: [],
        status: 'designed',
        executed: false,
        baselineRestored: false,
      }),
    );
    const challenge = await writeDraft(
      service,
      'challenge',
      sampleChallenge({
        targetType: 'experiment',
        targetId: 'exp-retired-claim',
      }),
    );
    await writeDraft(
      service,
      'claim_set',
      {
        items: [hypothesisClaim('ws-retired-claim', 'claim-current')],
      },
      { supersedes: oldSet.manifest.artifactId },
    );
    expect((await service.snapshot(SESSION_ID)).record(experiment.manifest.artifactId).manifest.status).toBe('stale');
    expect((await service.snapshot(SESSION_ID)).record(challenge.manifest.artifactId).manifest.status).toBe('stale');
    expect(
      (await service.snapshot(SESSION_ID))
        .list()
        .filter((entry) => entry.status === 'stale')
        .map((entry) => entry.artifactId),
    ).toEqual([experiment.manifest.artifactId, challenge.manifest.artifactId]);
    expect((await service.snapshot(SESSION_ID)).graphRecords().map((item) => item.manifest.artifactId)).toContain(
      experiment.manifest.artifactId,
    );
    expect((await service.snapshot(SESSION_ID)).lookup().getClaim('claim-retired')).toBeNull();
    expect((await service.snapshot(SESSION_ID)).lookup().getClaim('claim-current')).toMatchObject({
      claimId: 'claim-current',
    });
  });

  it('does not commit a ready replacement against evidence changed by the same transaction', async () => {
    const { resolver, service } = createInvestigationHarness();
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-replacement-source'));
    const oldSet = await writeDraft(service, 'claim_set', {
      items: [hypothesisClaim('ws-replacement-source', 'claim-before')],
    });
    const evidence = await writeDraft(
      service,
      'evidence',
      {
        ...evidenceOf('ws-replacement-source', seedNote(resolver), 'ev-replacement-source'),
        claimIds: ['claim-before'],
      },
      { status: 'ready', sourceRefs: [{ artifactId: world.manifest.artifactId, expectedHash: world.contentHash }] },
    );

    await expect(
      async () =>
        await writeDraft(
          service,
          'claim_set',
          {
            items: [hypothesisClaim('ws-replacement-source', 'claim-after')],
          },
          {
            status: 'ready',
            supersedes: oldSet.manifest.artifactId,
            sourceRefs: [{ artifactId: evidence.manifest.artifactId, expectedHash: evidence.contentHash }],
          },
        ),
    ).rejects.toThrow(/source .* changes during this write/);

    expect((await service.snapshot(SESSION_ID)).record(oldSet.manifest.artifactId).manifest.status).toBe('draft');
    expect(
      (await service.snapshot(SESSION_ID)).record(evidence.manifest.artifactId, evidence.contentHash),
    ).toMatchObject({
      manifest: { status: 'ready' },
      record: { stale: false },
    });
    expect((await service.snapshot(SESSION_ID)).list()).toHaveLength(3);
    const replacement = await writeDraft(
      service,
      'claim_set',
      {
        items: [{ ...hypothesisClaim('ws-replacement-source', 'claim-before'), statement: 'A revised hypothesis.' }],
      },
      {
        status: 'ready',
        supersedes: oldSet.manifest.artifactId,
        sourceRefs: [{ artifactId: evidence.manifest.artifactId, expectedHash: evidence.contentHash }],
      },
    );
    expect((await service.snapshot(SESSION_ID)).record(replacement.manifest.artifactId).manifest.status).toBe('ready');
  });

  it.each(['claim', 'experiment'] as const)(
    'keeps checkpoints live when claims supersede while staling dependent challenges and preserving audit records (%s)',
    async (targetType) => {
      const { service } = createInvestigationHarness();
      const world = await writeDraft(service, 'world_state', baselineWorld('ws-checkpoint-retire'));
      const oldSet = await writeDraft(service, 'claim_set', {
        items: [hypothesisClaim('ws-checkpoint-retire', 'claim-before-checkpoint')],
      });
      if (targetType === 'experiment')
        await writeDraft(
          service,
          'experiment',
          recordedExperiment({
            experimentId: 'exp-before-checkpoint',
            hypothesisClaimId: 'claim-before-checkpoint',
            baselineWorldStateId: 'ws-checkpoint-retire',
            variantWorldStateId: 'ws-checkpoint-retire',
            restoredWorldStateId: 'ws-checkpoint-retire',
            verifyEvidenceIds: [],
            status: 'designed',
            executed: false,
            baselineRestored: false,
          }),
        );
      const challenge = await writeDraft(
        service,
        'challenge',
        sampleChallenge({
          challengeId: 'ch-before-checkpoint',
          targetType,
          targetId: targetType === 'claim' ? 'claim-before-checkpoint' : 'exp-before-checkpoint',
        }),
      );
      const checkpoint = await service.writeRecord(SESSION_ID, () => ({
        kind: 'checkpoint',
        mission: 'debugger',
        title: 'Current checkpoint',
        summary: 'Pre-supersede snapshot',
        status: 'ready',
        record: sampleCheckpoint({
          currentWorldStateId: 'ws-checkpoint-retire',
        }),
        sourceRefs: [{ artifactId: world.manifest.artifactId, expectedHash: world.contentHash }],
      }));
      await writeDraft(
        service,
        'claim_set',
        { items: [hypothesisClaim('ws-checkpoint-retire', 'claim-after-checkpoint')] },
        {
          supersedes: oldSet.manifest.artifactId,
        },
      );
      expect(
        (await service.snapshot(SESSION_ID)).list().find((entry) => entry.artifactId === checkpoint.manifest.artifactId)
          ?.status,
      ).toBe('ready');
      expect(
        (await service.snapshot(SESSION_ID)).list().find((entry) => entry.artifactId === challenge.manifest.artifactId)
          ?.status,
      ).toBe('stale');
      const historical = (await service.snapshot(SESSION_ID)).record(
        checkpoint.manifest.artifactId,
        checkpoint.contentHash,
      );
      expect(historical.manifest.status).toBe('ready');
      expect(historical.contentHash).toBe(checkpoint.contentHash);
      expect((await service.snapshot(SESSION_ID)).graphRecords().map((item) => item.manifest.artifactId)).toContain(
        challenge.manifest.artifactId,
      );
      if (targetType === 'experiment')
        await expect(
          async () =>
            await writeDraft(
              service,
              'checkpoint',
              sampleCheckpoint({
                checkpointId: 'cp-expired-experiment',
                currentWorldStateId: 'ws-checkpoint-retire',
                completedExperiments: ['exp-before-checkpoint'],
              }),
            ),
        ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
      const current = await writeDraft(
        service,
        'checkpoint',
        sampleCheckpoint({
          checkpointId: 'cp-current-audit',
          currentWorldStateId: 'ws-checkpoint-retire',
          criticalArtifactRefs: [challenge.manifest.artifactId, oldSet.manifest.artifactId],
        }),
      );
      expect((await service.snapshot(SESSION_ID)).record(current.manifest.artifactId).manifest.status).toBe('draft');
    },
  );

  it.each(['evidence', 'evidence_pack'] as const)(
    'retires %s IDs and their semantic dependents without losing audit history',
    async (kind) => {
      const { resolver, service } = createInvestigationHarness();
      const world = await writeDraft(service, 'world_state', baselineWorld('ws-retired-evidence'));
      const note = seedNote(resolver);
      const recordFor = (id: string) =>
        kind === 'evidence'
          ? evidenceOf('ws-retired-evidence', note, id)
          : {
              items: [
                evidenceOf('ws-retired-evidence', note, id),
                evidenceOf('ws-retired-evidence', note, 'ev-retained'),
              ],
            };
      const old = await writeDraft(service, kind, recordFor('ev-retired'));
      await writeDraft(service, 'claim', hypothesisClaim('ws-retired-evidence', 'hyp-retired-evidence'));
      const experiment = await writeDraft(
        service,
        'experiment',
        recordedExperiment({
          experimentId: 'exp-retired-evidence',
          hypothesisClaimId: 'hyp-retired-evidence',
          baselineWorldStateId: 'ws-retired-evidence',
          variantWorldStateId: 'ws-retired-evidence',
          restoredWorldStateId: 'ws-retired-evidence',
          verifyEvidenceIds: ['ev-retired'],
          status: 'designed',
          executed: false,
          baselineRestored: false,
        }),
      );
      const challenge = await writeDraft(
        service,
        'challenge',
        sampleChallenge({
          challengeId: 'ch-retired-evidence',
          targetType: 'evidence',
          targetId: 'ev-retired',
        }),
      );
      const experimentChallenge = await writeDraft(
        service,
        'challenge',
        sampleChallenge({
          challengeId: 'ch-retired-evidence-experiment',
          targetType: 'experiment',
          targetId: 'exp-retired-evidence',
        }),
      );
      const report = await writeDraft(service, 'report', sampleReport({ claimIds: [], evidenceIds: ['ev-retired'] }));
      const checkpoint = await service.writeRecord(SESSION_ID, () => ({
        kind: 'checkpoint',
        mission: 'debugger',
        title: 'Evidence review',
        summary: 'Checkpoint snapshot',
        status: 'ready',
        record: sampleCheckpoint({
          currentWorldStateId: 'ws-retired-evidence',
        }),
        sourceRefs: [{ artifactId: world.manifest.artifactId, expectedHash: world.contentHash }],
      }));
      const replacement = await service.writeRecord(SESSION_ID, () => ({
        kind,
        mission: 'debugger',
        title: 'Qualified evidence',
        summary: 'Narrow original observation',
        status: 'ready',
        record: recordFor('ev-current'),
        supersedes: old.manifest.artifactId,
        sourceRefs: [
          { artifactId: old.manifest.artifactId, expectedHash: old.contentHash },
          { artifactId: challenge.manifest.artifactId, expectedHash: challenge.contentHash },
        ],
      }));
      expect((await service.snapshot(SESSION_ID)).record(replacement.manifest.artifactId).manifest.status).toBe(
        'ready',
      );
      for (const artifact of [experiment, challenge, experimentChallenge, report]) {
        expect(
          (await service.snapshot(SESSION_ID)).record(artifact.manifest.artifactId, artifact.contentHash).manifest
            .status,
        ).toBe('stale');
      }
      expect(
        (await service.snapshot(SESSION_ID)).record(checkpoint.manifest.artifactId, checkpoint.contentHash).manifest
          .status,
      ).toBe('ready');
      expect((await service.snapshot(SESSION_ID)).record(challenge.manifest.artifactId).record).toMatchObject({
        status: 'open',
        targetRef: { type: 'evidence', id: 'ev-retired' },
      });
      const lookup = (await service.snapshot(SESSION_ID)).lookup();
      expect(lookup.getEvidence('ev-retired')).toBeNull();
      expect(lookup.getEvidence('ev-current')).toMatchObject({ evidenceId: 'ev-current' });
      if (kind === 'evidence_pack')
        expect(lookup.getEvidence('ev-retained')).toMatchObject({ evidenceId: 'ev-retained' });
      await expect(
        async () =>
          await writeDraft(
            service,
            'challenge',
            sampleChallenge({
              challengeId: 'ch-invalid-retired-target',
              targetType: 'evidence',
              targetId: 'ev-retired',
            }),
          ),
      ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
      expect(
        (await service.snapshot(SESSION_ID))
          .graphRecords()
          .find((item) => item.manifest.artifactId === old.manifest.artifactId)?.manifest.status,
      ).toBe('superseded');
      expect((await service.snapshot(SESSION_ID)).projection().storeDegraded).toBe(false);
    },
  );

  it('repairs a prior evidence supersede with a dependent challenge left live while preserving checkpoint state', async () => {
    const { resolver, service } = createInvestigationHarness();
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-evidence-repair'));
    const note = seedNote(resolver);
    const old = await writeDraft(service, 'evidence', evidenceOf('ws-evidence-repair', note, 'ev-before-repair'));
    const challenge = await service.writeRecord(SESSION_ID, () => ({
      kind: 'challenge',
      mission: 'debugger',
      title: 'Original evidence review',
      summary: 'Original target',
      status: 'ready',
      record: sampleChallenge({
        challengeId: 'ch-evidence-repair',
        targetType: 'evidence',
        targetId: 'ev-before-repair',
      }),
      sourceRefs: [{ artifactId: old.manifest.artifactId, expectedHash: old.contentHash }],
    }));
    const checkpoint = await service.writeRecord(SESSION_ID, () => ({
      kind: 'checkpoint',
      mission: 'debugger',
      title: 'Recovery checkpoint',
      summary: 'Original checkpoint',
      status: 'ready',
      record: sampleCheckpoint({ currentWorldStateId: 'ws-evidence-repair' }),
      sourceRefs: [{ artifactId: world.manifest.artifactId, expectedHash: world.contentHash }],
    }));
    await writeDraft(service, 'evidence', evidenceOf('ws-evidence-repair', note, 'ev-after-repair'), {
      supersedes: old.manifest.artifactId,
    });
    overwriteInvestigationManifest(resolver, challenge.manifest.artifactId, { status: 'ready' });
    const file = indexPath(resolver.resolve(SESSION_ID, 'session://investigation/index.json').sessionPath);
    const index = JSON.parse(readFileSync(file, 'utf8')) as {
      artifacts: Array<{ artifactId: string; status: string }>;
    };
    writeFileSync(
      file,
      serializeInvestigationJson({
        ...index,
        artifacts: index.artifacts.map((entry) =>
          entry.artifactId === challenge.manifest.artifactId ? { ...entry, status: 'ready' } : entry,
        ),
      }),
    );
    expect((await service.snapshot(SESSION_ID)).projection().storeDegraded).toBe(false);
    const repairedChallenge = (await service.snapshot(SESSION_ID)).record(
      challenge.manifest.artifactId,
      challenge.contentHash,
    );
    expect(repairedChallenge.manifest.status).toBe('stale');
    expect(repairedChallenge.contentHash).toBe(challenge.contentHash);
    expect(
      (await service.snapshot(SESSION_ID)).record(checkpoint.manifest.artifactId, checkpoint.contentHash).manifest
        .status,
    ).toBe('ready');
    expect((await service.snapshot(SESSION_ID)).graphRecords()).toHaveLength(5);
  });

  it('keeps checkpoint active during read repair after a claim set supersedes', async () => {
    const { service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-stale-checkpoint'));
    const oldSet = await writeDraft(service, 'claim_set', {
      items: [hypothesisClaim('ws-stale-checkpoint', 'claim-old-cp')],
    });
    await writeDraft(
      service,
      'challenge',
      sampleChallenge({ challengeId: 'ch-old-cp', targetType: 'claim', targetId: 'claim-old-cp' }),
    );
    const checkpoint = await writeDraft(
      service,
      'checkpoint',
      sampleCheckpoint({
        currentWorldStateId: 'ws-stale-checkpoint',
      }),
    );
    await writeDraft(
      service,
      'claim_set',
      { items: [hypothesisClaim('ws-stale-checkpoint', 'claim-new-cp')] },
      {
        supersedes: oldSet.manifest.artifactId,
      },
    );
    expect((await service.snapshot(SESSION_ID)).projection().storeDegraded).toBe(false);
    const archived = (await service.snapshot(SESSION_ID)).graphRecords();
    expect(archived.find((item) => item.manifest.artifactId === checkpoint.manifest.artifactId)?.manifest.status).toBe(
      'draft',
    );
    expect(
      (await service.snapshot(SESSION_ID)).record(checkpoint.manifest.artifactId, checkpoint.contentHash).contentHash,
    ).toBe(checkpoint.contentHash);
  });

  it('repairs a prior ClaimSet supersede whose old draft experiment remained live', async () => {
    const { resolver, service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-retire-repair'));
    const oldSet = await writeDraft(service, 'claim_set', {
      items: [hypothesisClaim('ws-retire-repair', 'claim-before-repair')],
    });
    const experiment = await writeDraft(
      service,
      'experiment',
      recordedExperiment({
        experimentId: 'exp-before-repair',
        hypothesisClaimId: 'claim-before-repair',
        baselineWorldStateId: 'ws-retire-repair',
        variantWorldStateId: 'ws-retire-repair',
        restoredWorldStateId: 'ws-retire-repair',
        verifyEvidenceIds: [],
        status: 'designed',
        executed: false,
        baselineRestored: false,
      }),
    );
    await writeDraft(
      service,
      'claim_set',
      {
        items: [hypothesisClaim('ws-retire-repair', 'claim-after-repair')],
      },
      { supersedes: oldSet.manifest.artifactId },
    );
    overwriteInvestigationManifest(resolver, experiment.manifest.artifactId, { status: 'draft' });
    const file = indexPath(resolver.resolve(SESSION_ID, 'session://investigation/index.json').sessionPath);
    const index = JSON.parse(readFileSync(file, 'utf8')) as {
      artifacts: Array<{ artifactId: string; status: string }>;
    };
    writeFileSync(
      file,
      serializeInvestigationJson({
        ...index,
        artifacts: index.artifacts.map((entry) =>
          entry.artifactId === experiment.manifest.artifactId ? { ...entry, status: 'draft' } : entry,
        ),
      }),
    );
    expect((await service.snapshot(SESSION_ID)).projection().storeDegraded).toBe(false);
    expect((await service.snapshot(SESSION_ID)).record(experiment.manifest.artifactId).manifest.status).toBe('stale');
    expect((await service.snapshot(SESSION_ID)).graphRecords().map((item) => item.manifest.artifactId)).toContain(
      experiment.manifest.artifactId,
    );
  });

  it('P1-2 live pack and set members resolve for refs', { timeout: 15_000 }, async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    await writeDraft(service, 'world_state', baselineWorld('ws-agg-a'));
    await writeDraft(service, 'world_state', exclusiveWorld('ws-agg-b'));
    await writeDraft(service, 'world_state', baselineWorld('ws-agg-c'));
    const packed = await writeDraft(service, 'evidence_pack', {
      items: [evidenceOf('ws-agg-c', note, 'ev-pack-only')],
    });
    const set = await writeDraft(service, 'claim_set', {
      items: [hypothesisClaim('ws-agg-a', 'claim-set-only')],
    });
    const lookup = (await service.snapshot(SESSION_ID)).lookup();
    expect(lookup.getEvidence('ev-pack-only')).toMatchObject({ evidenceId: 'ev-pack-only' });
    expect(lookup.getClaim('claim-set-only')).toMatchObject({ claimId: 'claim-set-only' });
    expect(
      (
        await writeDraft(
          service,
          'experiment',
          recordedExperiment({
            experimentId: 'exp-pack-verify',
            hypothesisClaimId: 'claim-set-only',
            baselineWorldStateId: 'ws-agg-a',
            variantWorldStateId: 'ws-agg-b',
            restoredWorldStateId: 'ws-agg-c',
            verifyEvidenceIds: ['ev-pack-only'],
          }),
        )
      ).manifest.kind,
    ).toBe('experiment');
    expect(
      (
        await writeDraft(service, 'claim', {
          ...hypothesisClaim('ws-agg-a', 'claim-supports-set'),
          supports: ['claim-set-only'],
        })
      ).manifest.kind,
    ).toBe('claim');
    expect(
      (
        await writeDraft(service, 'claim', {
          ...hypothesisClaim('ws-agg-a', 'claim-contradicts-set'),
          contradicts: ['claim-set-only'],
        })
      ).manifest.kind,
    ).toBe('claim');
    const source = (await service.snapshot(SESSION_ID)).lookup().getClaim('claim-set-only');
    expect(source).toBeTruthy();
    if (!source) throw new Error('expected live ClaimSet member');
    expect(
      (
        await writeDraft(
          service,
          'report',
          sampleReport({
            claimIds: [source.claimId],
            evidenceIds: ['ev-pack-only'],
          }),
        )
      ).manifest.kind,
    ).toBe('report');
    await writeDraft(
      service,
      'claim_set',
      {
        items: [hypothesisClaim('ws-agg-a', 'claim-set-next')],
      },
      { supersedes: set.manifest.artifactId },
    );
    await writeDraft(
      service,
      'evidence_pack',
      {
        items: [evidenceOf('ws-agg-c', note, 'ev-pack-next')],
      },
      { supersedes: packed.manifest.artifactId },
    );
    const after = (await service.snapshot(SESSION_ID)).lookup();
    expect(after.getClaim('claim-set-only')).toBeNull();
    expect(after.getClaim('claim-set-next')).toMatchObject({ claimId: 'claim-set-next' });
    expect(after.getEvidence('ev-pack-only')).toBeNull();
    expect(after.getEvidence('ev-pack-next')).toMatchObject({ evidenceId: 'ev-pack-next' });
    await expect(
      async () =>
        await writeDraft(service, 'claim', {
          ...hypothesisClaim('ws-agg-a', 'claim-uses-old-set'),
          supports: ['claim-set-only'],
        }),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
    await expect(
      async () =>
        await writeDraft(
          service,
          'experiment',
          recordedExperiment({
            experimentId: 'exp-old-pack',
            hypothesisClaimId: 'claim-set-next',
            baselineWorldStateId: 'ws-agg-a',
            variantWorldStateId: 'ws-agg-b',
            restoredWorldStateId: 'ws-agg-c',
            verifyEvidenceIds: ['ev-pack-only'],
          }),
        ),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
  });

  it('P1-A does not mark existing evidence stale when mutate write fails validation', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-p1a'));
    const evidence = await writeDraft(service, 'evidence', evidenceOf('ws-p1a', note, 'ev-p1a'));
    expect(evidence.record).toMatchObject({ stale: false });
    const polluted = {
      ...exclusiveWorld('ws-p1a', true),
      replay: { adapter: 'vk', driver: 'adreno', device: 'device-0' },
    };
    await expect(
      async () => await writeDraft(service, 'world_state', polluted, { artifactId: world.manifest.artifactId }),
    ).rejects.toThrow(/INVESTIGATION_DUPLICATE_ID/);
    expect((await service.snapshot(SESSION_ID)).record(evidence.manifest.artifactId).record).toMatchObject({
      stale: false,
    });
    expect((await service.snapshot(SESSION_ID)).record(evidence.manifest.artifactId).manifest.status).not.toBe('stale');
    await expect(
      async () =>
        await service.writeRecord(SESSION_ID, () => ({
          kind: 'world_state',
          mission: 'debugger',
          title: 'ready mutate fail',
          summary: 'must not stale existing evidence',
          record: polluted,
          supersedes: world.manifest.artifactId,
          status: 'ready',
          sourceRefs: [],
        })),
    ).rejects.toThrow(/INVESTIGATION_READY_DENIED/);
    const afterReadyFail = (await service.snapshot(SESSION_ID)).record(evidence.manifest.artifactId);
    expect(afterReadyFail.record).toMatchObject({ stale: false });
    expect(afterReadyFail.manifest.status).not.toBe('stale');
    expect((await service.snapshot(SESSION_ID)).record(world.manifest.artifactId).manifest.status).toBe('draft');
  });

  it('P1-B fail-closes when index remaps artifact A onto B', async () => {
    const { sessionPath, service } = createInvestigationHarness();
    const first = await writeDraft(service, 'world_state', baselineWorld('ws-idx-a'));
    const second = await writeDraft(service, 'world_state', baselineWorld('ws-idx-b'));
    const raw = JSON.parse(readFileSync(indexPath(sessionPath), 'utf8')) as {
      artifacts: Array<Record<string, unknown>>;
    };
    const mapped = raw.artifacts.find((entry) => entry.artifactId === first.manifest.artifactId);
    const target = raw.artifacts.find((entry) => entry.artifactId === second.manifest.artifactId);
    expect(mapped && target).toBeTruthy();
    if (!mapped || !target) throw new Error('expected both index entries');
    mapped.contentUri = target.contentUri;
    mapped.manifestUri = target.manifestUri;
    mapped.contentHash = target.contentHash;
    mapped.recordKey = target.recordKey;
    writeFileSync(indexPath(sessionPath), `${JSON.stringify(raw)}\n`, 'utf8');
    await expect(async () => (await service.snapshot(SESSION_ID)).record(first.manifest.artifactId)).rejects.toThrow(
      /INVESTIGATION_INDEX_CORRUPT/,
    );
    await expect(async () => (await service.snapshot(SESSION_ID)).list()).rejects.toThrow(
      /INVESTIGATION_INDEX_CORRUPT/,
    );
  });

  it('P1-C requires supersedes for composite record ids', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    await writeDraft(service, 'world_state', baselineWorld('ws-comp'));
    const claim = await writeDraft(service, 'claim', observedClaim('ws-comp', 'claim-owned'));
    const evidence = await writeDraft(service, 'evidence', evidenceOf('ws-comp', note, 'ev-owned'));
    await expect(
      async () =>
        await writeDraft(service, 'evidence_pack', {
          items: [evidenceOf('ws-comp', note, 'ev-owned')],
        }),
    ).rejects.toThrow(/INVESTIGATION_DUPLICATE_ID/);
    await expect(
      async () =>
        await writeDraft(service, 'evidence_pack', {
          items: [evidenceOf('ws-comp', note, 'ev-dup'), evidenceOf('ws-comp', note, 'ev-dup')],
        }),
    ).rejects.toThrow(/INVESTIGATION_DUPLICATE_ID/);
    await expect(
      async () =>
        await writeDraft(service, 'claim_set', {
          items: [hypothesisClaim('ws-comp', 'claim-owned')],
        }),
    ).rejects.toThrow(/INVESTIGATION_DUPLICATE_ID/);
    const cited = await writeDraft(
      service,
      'report',
      sampleReport({
        claimIds: [(claim.record as ClaimRecord).claimId],
        evidenceIds: ['ev-owned'],
      }),
    );
    expect(cited.manifest.supersedes).toBeUndefined();
    expect((await service.snapshot(SESSION_ID)).lookup().getClaim('claim-owned')).toMatchObject({
      claimId: 'claim-owned',
    });
    const report = await writeDraft(
      service,
      'report',
      sampleReport({
        claimIds: ['claim-owned'],
        evidenceIds: ['ev-owned'],
      }),
    );
    const shared = await writeDraft(
      service,
      'report',
      sampleReport({
        claimIds: ['claim-owned'],
        evidenceIds: ['ev-owned'],
      }),
    );
    expect(shared.manifest.kind).toBe('report');
    const replaced = await writeDraft(
      service,
      'report',
      sampleReport({
        claimIds: ['claim-owned'],
        evidenceIds: ['ev-owned'],
      }),
      { supersedes: report.manifest.artifactId },
    );
    expect(replaced.supersededArtifactId).toBe(report.manifest.artifactId);
    const packed = await writeDraft(
      service,
      'evidence_pack',
      {
        items: [evidenceOf('ws-comp', note, 'ev-owned')],
      },
      { supersedes: evidence.manifest.artifactId },
    );
    expect(packed.supersededArtifactId).toBe(evidence.manifest.artifactId);
  });

  it('P1-D closes evidence references and claim supports/contradicts', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    await writeDraft(service, 'world_state', baselineWorld('ws-refs'));
    const claim = await writeDraft(service, 'claim', observedClaim('ws-refs', 'claim-target'));
    expect(
      (
        await writeDraft(service, 'evidence', {
          ...evidenceOf('ws-refs', note, 'ev-linked'),
          claimIds: ['claim-target'],
        })
      ).manifest.kind,
    ).toBe('evidence');
    expect(
      (
        await writeDraft(service, 'claim', {
          ...hypothesisClaim('ws-refs', 'claim-supports'),
          supports: ['claim-target'],
        })
      ).manifest.kind,
    ).toBe('claim');
    expect(
      (
        await writeDraft(service, 'claim', {
          ...hypothesisClaim('ws-refs', 'claim-contradicts'),
          contradicts: ['claim-target'],
        })
      ).manifest.kind,
    ).toBe('claim');
    await expect(
      async () =>
        await writeDraft(service, 'evidence', {
          ...evidenceOf('ws-refs', note, 'ev-ghost-claim'),
          claimIds: ['claim-ghost'],
        }),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
    await expect(
      async () =>
        await writeDraft(service, 'evidence', {
          ...evidenceOf('ws-refs', note, 'ev-hash-mismatch'),
          artifactRefs: [{ uri: note.uri, expectedHash: 'f'.repeat(64) }],
        }),
    ).rejects.toThrow(/INVESTIGATION_HASH_MISMATCH/);
    await expect(
      async () =>
        await writeDraft(service, 'evidence', {
          ...evidenceOf('ws-refs', note, 'ev-hash-len'),
          contentHashes: [],
        }),
    ).rejects.toThrow(/INVESTIGATION_SCHEMA_INVALID/);
    await expect(
      async () =>
        await writeDraft(service, 'evidence', {
          ...evidenceOf('ws-refs', note, 'ev-unanchored-tool'),
          artifactRefs: [],
        }),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
    await expect(
      async () =>
        await writeDraft(service, 'claim', {
          ...hypothesisClaim('ws-refs', 'claim-ghost-sup'),
          supports: ['claim-does-not-exist'],
        }),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
    await expect(
      async () =>
        await writeDraft(service, 'claim', {
          ...hypothesisClaim('ws-refs', 'claim-self'),
          supports: ['claim-self'],
        }),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
    await expect(
      async () =>
        await writeDraft(service, 'claim', {
          ...hypothesisClaim('ws-refs', 'claim-ghost-con'),
          contradicts: ['claim-does-not-exist'],
        }),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
    expect(claim.manifest.kind).toBe('claim');
  });

  it('P1-E historical record ids require supersedes after replace', async () => {
    const { service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-hist'));
    const first = await writeDraft(service, 'claim', observedClaim('ws-hist', 'C1'));
    const latest = await writeDraft(service, 'claim', observedClaim('ws-hist', 'C2'), {
      supersedes: first.manifest.artifactId,
    });
    await expect(async () => await writeDraft(service, 'claim', observedClaim('ws-hist', 'C1'))).rejects.toThrow(
      /INVESTIGATION_DUPLICATE_ID/,
    );
    const reused = await writeDraft(service, 'claim', observedClaim('ws-hist', 'C1'), {
      supersedes: latest.manifest.artifactId,
    });
    expect(reused.supersededArtifactId).toBe(latest.manifest.artifactId);
    expect((await service.snapshot(SESSION_ID)).lookup().getClaim('C1')).toMatchObject({ claimId: 'C1' });
  });

  it('P1-F resolves live pack and set members through lookup', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    await writeDraft(service, 'world_state', baselineWorld('ws-a'));
    await writeDraft(service, 'world_state', exclusiveWorld('ws-b'));
    await writeDraft(service, 'world_state', baselineWorld('ws-c'));
    const set = await writeDraft(service, 'claim_set', { items: [hypothesisClaim('ws-a', 'claim-set-only')] });
    const pack = await writeDraft(service, 'evidence_pack', { items: [evidenceOf('ws-c', note, 'ev-pack-only')] });
    const lookup = (await service.snapshot(SESSION_ID)).lookup();
    expect(lookup.getClaim('claim-set-only')).toMatchObject({ claimId: 'claim-set-only' });
    expect(lookup.getEvidence('ev-pack-only')).toMatchObject({ evidenceId: 'ev-pack-only' });
    expect(
      (
        await writeDraft(
          service,
          'experiment',
          recordedExperiment({
            experimentId: 'exp-pack-verify',
            hypothesisClaimId: 'claim-set-only',
            baselineWorldStateId: 'ws-a',
            variantWorldStateId: 'ws-b',
            restoredWorldStateId: 'ws-c',
            verifyEvidenceIds: ['ev-pack-only'],
          }),
        )
      ).manifest.kind,
    ).toBe('experiment');
    expect(
      (
        await writeDraft(service, 'claim', {
          ...observedClaim('ws-a', 'claim-supports-set'),
          supports: ['claim-set-only'],
        })
      ).manifest.kind,
    ).toBe('claim');
    expect(
      (
        await writeDraft(service, 'claim', {
          ...observedClaim('ws-a', 'claim-contradicts-set'),
          contradicts: ['claim-set-only'],
        })
      ).manifest.kind,
    ).toBe('claim');
    expect(
      (
        await writeDraft(
          service,
          'report',
          sampleReport({
            claimIds: ['claim-set-only'],
            evidenceIds: ['ev-pack-only'],
          }),
        )
      ).manifest.kind,
    ).toBe('report');
    await writeDraft(
      service,
      'claim_set',
      { items: [hypothesisClaim('ws-a', 'claim-set-next')] },
      {
        supersedes: set.manifest.artifactId,
      },
    );
    await writeDraft(
      service,
      'evidence_pack',
      { items: [evidenceOf('ws-c', note, 'ev-pack-next')] },
      {
        supersedes: pack.manifest.artifactId,
      },
    );
    const after = (await service.snapshot(SESSION_ID)).lookup();
    expect(after.getClaim('claim-set-only')).toBeNull();
    expect(after.getEvidence('ev-pack-only')).toBeNull();
    expect(after.getClaim('claim-set-next')).toMatchObject({ claimId: 'claim-set-next' });
    expect(after.getEvidence('ev-pack-next')).toMatchObject({ evidenceId: 'ev-pack-next' });
    await expect(
      async () =>
        await writeDraft(service, 'claim', {
          ...observedClaim('ws-a', 'claim-stale-set-ref'),
          supports: ['claim-set-only'],
        }),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
  });

  it('P1-1 marks EvidencePack members stale when bound WorldState is polluted', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-pack-stale'));
    const pack = await writeDraft(service, 'evidence_pack', {
      items: [evidenceOf('ws-pack-stale', note, 'ev-pack-member')],
    });
    expect(pack.record).toMatchObject({
      items: [expect.objectContaining({ evidenceId: 'ev-pack-member', stale: false })],
    });
    const polluted = await writeDraft(
      service,
      'world_state',
      {
        ...exclusiveWorld('ws-pack-stale', true),
        replay: { adapter: 'vk', driver: 'adreno', device: 'device-0' },
        validity: 'polluted',
      },
      { supersedes: world.manifest.artifactId },
    );
    expect(polluted.record).toMatchObject({ validity: 'polluted' });
    const reread = (await service.snapshot(SESSION_ID)).record(pack.manifest.artifactId);
    expect(reread.record).toMatchObject({
      items: [expect.objectContaining({ evidenceId: 'ev-pack-member', stale: true })],
    });
    expect(reread.manifest.contentHash).toBe(reread.contentHash);
    const listed = (await service.snapshot(SESSION_ID))
      .list()
      .find((entry) => entry.artifactId === pack.manifest.artifactId);
    expect(listed?.contentHash).toBe(reread.contentHash);
    expect(listed?.status).toBe('stale');
    expect(reread.manifest.status).toBe('stale');
    expect((await service.snapshot(SESSION_ID)).lookup().getEvidence('ev-pack-member')).toMatchObject({ stale: true });
  });

  it('P1-2 rejects observed_fact Claim with unresolved experimentId', async () => {
    const { service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-obs-exp'));
    await expect(
      async () =>
        await writeDraft(service, 'claim', {
          ...observedClaim('ws-obs-exp', 'claim-ghost-exp'),
          experimentId: 'exp-ghost',
        }),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED/);
  });

  it('P1-1 ready claim becomes stale when source evidence hash changes', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-ready-src'));
    const evidence = await writeDraft(service, 'evidence', evidenceOf('ws-ready-src', note, 'ev-ready-src'));
    const claim = await service.writeRecord(SESSION_ID, () => ({
      kind: 'claim',
      mission: 'debugger',
      title: 'ready claim',
      summary: 'depends on evidence hash',
      record: observedClaim('ws-ready-src', 'claim-ready-src', ['ev-ready-src']),
      sourceRefs: [{ artifactId: evidence.manifest.artifactId, expectedHash: evidence.contentHash }],
      status: 'ready',
    }));
    expect(claim.manifest.status).toBe('ready');
    const polluted = await writeDraft(
      service,
      'world_state',
      {
        ...exclusiveWorld('ws-ready-src', true),
        replay: { adapter: 'vk', driver: 'adreno', device: 'device-0' },
        validity: 'polluted',
      },
      { supersedes: world.manifest.artifactId },
    );
    expect(polluted.record).toMatchObject({ validity: 'polluted' });
    const evidenceAfter = (await service.snapshot(SESSION_ID)).record(evidence.manifest.artifactId);
    expect(evidenceAfter.manifest.status).toBe('stale');
    expect(evidenceAfter.contentHash).not.toBe(evidence.contentHash);
    const claimAfter = (await service.snapshot(SESSION_ID)).record(claim.manifest.artifactId);
    expect(claimAfter.manifest.status).not.toBe('ready');
    expect(claimAfter.manifest.status).toBe('stale');
  });

  it('P1-2 index status contentHash createdAt supersedes must match manifest', async () => {
    const { sessionPath, service } = createInvestigationHarness();
    const first = await writeDraft(service, 'world_state', baselineWorld('ws-idx-status'));
    await writeDraft(service, 'world_state', baselineWorld('ws-idx-status'), {
      supersedes: first.manifest.artifactId,
    });
    expect((await service.snapshot(SESSION_ID)).record(first.manifest.artifactId).manifest.status).toBe('superseded');
    const raw = JSON.parse(readFileSync(indexPath(sessionPath), 'utf8')) as {
      artifacts: Array<Record<string, unknown>>;
    };
    const superseded = raw.artifacts.find((entry) => entry.artifactId === first.manifest.artifactId);
    expect(superseded).toBeTruthy();
    if (!superseded) throw new Error('expected superseded index entry');
    superseded.status = 'ready';
    writeFileSync(indexPath(sessionPath), `${JSON.stringify(raw)}\n`, 'utf8');
    await expect(async () => (await service.snapshot(SESSION_ID)).list()).rejects.toThrow(
      /INVESTIGATION_INDEX_CORRUPT/,
    );
    await expect(async () => (await service.snapshot(SESSION_ID)).record(first.manifest.artifactId)).rejects.toThrow(
      /INVESTIGATION_INDEX_CORRUPT/,
    );
    await expect(async () =>
      (await service.snapshot(SESSION_ID)).lookup().getWorldState('ws-idx-status'),
    ).rejects.toThrow(/INVESTIGATION_INDEX_CORRUPT/);
  });

  it('P1-3 two reports may share the same evidence and experiment ids', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    await writeDraft(service, 'world_state', baselineWorld('ws-rep-a'));
    await writeDraft(service, 'world_state', exclusiveWorld('ws-rep-b'));
    await writeDraft(service, 'world_state', baselineWorld('ws-rep-c'));
    const source = await writeDraft(service, 'claim', observedClaim('ws-rep-a', 'claim-rep-src'));
    await writeDraft(service, 'evidence', evidenceOf('ws-rep-c', note, 'ev-shared'));
    await writeDraft(
      service,
      'experiment',
      recordedExperiment({
        experimentId: 'exp-shared',
        hypothesisClaimId: 'claim-rep-src',
        baselineWorldStateId: 'ws-rep-a',
        variantWorldStateId: 'ws-rep-b',
        restoredWorldStateId: 'ws-rep-c',
        verifyEvidenceIds: ['ev-shared'],
      }),
    );
    const first = await writeDraft(
      service,
      'report',
      sampleReport({
        claimIds: [(source.record as ClaimRecord).claimId],
        evidenceIds: ['ev-shared'],
        experimentIds: ['exp-shared'],
      }),
    );
    const second = await writeDraft(
      service,
      'report',
      sampleReport({
        claimIds: [(source.record as ClaimRecord).claimId],
        evidenceIds: ['ev-shared'],
        experimentIds: ['exp-shared'],
      }),
    );
    expect(first.manifest.kind).toBe('report');
    expect(second.manifest.kind).toBe('report');
    expect(first.record).toMatchObject({ evidenceIds: ['ev-shared'], experimentIds: ['exp-shared'] });
    expect(second.record).toMatchObject({ evidenceIds: ['ev-shared'], experimentIds: ['exp-shared'] });
  });

  it('P1-4 manifest worldStateId must resolve and match the record body', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-bound'));
    await writeDraft(service, 'world_state', baselineWorld('ws-other'));
    await writeDraft(service, 'evidence', evidenceOf('ws-bound', note));
    await expect(
      async () =>
        await writeDraft(service, 'claim', observedClaim('ws-bound'), {
          worldStateId: 'ws-missing',
        }),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED|INVESTIGATION_READY_DENIED/);
    await expect(
      async () =>
        await writeDraft(service, 'claim', observedClaim('ws-bound'), {
          worldStateId: 'ws-other',
        }),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED|INVESTIGATION_READY_DENIED/);
    await expect(
      async () =>
        await writeDraft(service, 'evidence', evidenceOf('ws-bound', note, 'ev-ghost-ws'), {
          worldStateId: 'ws-does-not-exist',
        }),
    ).rejects.toThrow(/INVESTIGATION_REF_UNRESOLVED|INVESTIGATION_READY_DENIED/);
    await expect(
      async () =>
        await service.writeRecord(SESSION_ID, () => ({
          kind: 'claim',
          mission: 'debugger',
          title: 'ready mismatch',
          summary: 'must fail closed',
          record: observedClaim('ws-bound', 'claim-ready-mismatch'),
          worldStateId: 'ws-other',
          sourceRefs: [{ artifactId: world.manifest.artifactId, expectedHash: world.contentHash }],
          status: 'ready',
        })),
    ).rejects.toThrow(/INVESTIGATION_READY_DENIED|INVESTIGATION_REF_UNRESOLVED/);
    const aligned = await writeDraft(service, 'claim', observedClaim('ws-bound', 'claim-aligned'), {
      worldStateId: 'ws-bound',
    });
    expect(aligned.manifest.worldStateId).toBe('ws-bound');
  });

  it('P1-5 WorldState validity stale marks bound evidence and pack members stale', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-validity-stale'));
    const evidence = await writeDraft(service, 'evidence', evidenceOf('ws-validity-stale', note, 'ev-vs'));
    const pack = await writeDraft(service, 'evidence_pack', {
      items: [evidenceOf('ws-validity-stale', note, 'ev-vs-pack')],
    });
    expect(evidence.record).toMatchObject({ stale: false });
    const staleWorld = await writeDraft(
      service,
      'world_state',
      {
        ...baselineWorld('ws-validity-stale'),
        validity: 'stale',
      },
      { supersedes: world.manifest.artifactId },
    );
    expect(staleWorld.record).toMatchObject({ validity: 'stale' });
    const staleEvidence = (await service.snapshot(SESSION_ID)).record(evidence.manifest.artifactId);
    expect(staleEvidence.record).toMatchObject({ stale: true });
    expect(staleEvidence.manifest.status).toBe('stale');
    const stalePack = (await service.snapshot(SESSION_ID)).record(pack.manifest.artifactId);
    expect(stalePack.record).toMatchObject({
      items: [expect.objectContaining({ evidenceId: 'ev-vs-pack', stale: true })],
    });
    expect(stalePack.manifest.status).toBe('stale');
  });

  it('P1-1 lookup does not consume a tampered Experiment body with stale hashes', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    await writeDraft(service, 'world_state', baselineWorld('ws-a'));
    const variant = await writeDraft(service, 'world_state', exclusiveWorld('ws-b'));
    await writeDraft(service, 'world_state', baselineWorld('ws-c'));
    await writeDraft(service, 'claim', hypothesisClaim('ws-a'));
    await writeDraft(service, 'evidence', evidenceOf('ws-c', note, 'ev-verify'));
    const experiment = await writeDraft(
      service,
      'experiment',
      recordedExperiment({
        experimentId: 'exp-tamper',
        hypothesisClaimId: 'claim-hyp',
        baselineWorldStateId: 'ws-a',
        variantWorldStateId: 'ws-b',
        restoredWorldStateId: 'ws-c',
        verifyEvidenceIds: ['ev-verify'],
      }),
    );
    overwriteInvestigationRecordBody(
      resolver,
      experiment.manifest.artifactId,
      recordedExperiment({
        experimentId: 'exp-tamper',
        hypothesisClaimId: 'claim-hyp',
        baselineWorldStateId: 'ws-a',
        variantWorldStateId: 'ws-b',
        restoredWorldStateId: 'ws-c',
        verifyEvidenceIds: ['ev-verify'],
        interventionType: 'none',
      }),
    );
    await expect(async () => (await service.snapshot(SESSION_ID)).list()).rejects.toThrow(
      /INVESTIGATION_HASH_MISMATCH|INVESTIGATION_INDEX_CORRUPT/,
    );
    await expect(async () =>
      (await service.snapshot(SESSION_ID)).record(experiment.manifest.artifactId),
    ).rejects.toThrow(/INVESTIGATION_HASH_MISMATCH|INVESTIGATION_INDEX_CORRUPT/);
    await expect(async () => (await service.snapshot(SESSION_ID)).lookup().getExperiment('exp-tamper')).rejects.toThrow(
      /INVESTIGATION_HASH_MISMATCH|INVESTIGATION_INDEX_CORRUPT/,
    );
    await expect(
      async () =>
        await writeDraft(service, 'claim', {
          ...hypothesisClaim('ws-a', 'claim-causal-tamper'),
          claimKind: 'causal_conclusion',
          experimentId: 'exp-tamper',
          epistemic: 'derived',
          verification: 'replay_counterfactual',
        }),
    ).rejects.toThrow(/INVESTIGATION_HASH_MISMATCH|INVESTIGATION_INDEX_CORRUPT|S-CAUSAL-01/);
    await expect(
      async () =>
        await writeDraft(service, 'world_state', exclusiveWorld('ws-b', true), {
          supersedes: variant.manifest.artifactId,
        }),
    ).rejects.toThrow(/INVESTIGATION_HASH_MISMATCH|INVESTIGATION_INDEX_CORRUPT/);
  });

  it('P1-2 read rejects planted ready manifests with empty sourceRefs', async () => {
    const { resolver, service } = createInvestigationHarness();
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-ready-empty'));
    forceReadyEmptySourceRefs(resolver, world.manifest.artifactId);
    await expect(async () => (await service.snapshot(SESSION_ID)).record(world.manifest.artifactId)).rejects.toThrow(
      /INVESTIGATION_READY_DENIED|INVESTIGATION_INDEX_CORRUPT/,
    );
    await expect(async () => (await service.snapshot(SESSION_ID)).list()).rejects.toThrow(
      /INVESTIGATION_READY_DENIED|INVESTIGATION_INDEX_CORRUPT/,
    );
    await expect(async () =>
      (await service.snapshot(SESSION_ID)).lookup().getWorldState('ws-ready-empty'),
    ).rejects.toThrow(/INVESTIGATION_READY_DENIED|INVESTIGATION_INDEX_CORRUPT/);
  });

  it('P1 read paths re-run record invariants after refs drift', async () => {
    const drifted = /INVESTIGATION_HASH_MISMATCH|INVESTIGATION_REF_UNRESOLVED|S-CTX-01/;
    const evidenceCase = createInvestigationHarness();
    const note = seedNote(evidenceCase.resolver);
    await writeDraft(evidenceCase.service, 'world_state', baselineWorld('ws-ctx'));
    const evidence = await writeDraft(evidenceCase.service, 'evidence', evidenceOf('ws-ctx', note, 'ev-ctx'));
    expect((await evidenceCase.service.snapshot(SESSION_ID)).record(evidence.manifest.artifactId).record).toMatchObject(
      {
        evidenceId: 'ev-ctx',
      },
    );
    expect(
      (await evidenceCase.service.snapshot(SESSION_ID)).list({ kind: 'evidence' }).map((entry) => entry.artifactId),
    ).toContain(evidence.manifest.artifactId);
    expect((await evidenceCase.service.snapshot(SESSION_ID)).lookup().getEvidence('ev-ctx')).toMatchObject({
      evidenceId: 'ev-ctx',
    });
    evidenceCase.resolver.write(SESSION_ID, note.uri, '{"note":"overwritten"}\n', { mimeType: 'application/json' });
    await expect(async () =>
      (await evidenceCase.service.snapshot(SESSION_ID)).record(evidence.manifest.artifactId),
    ).rejects.toThrow(drifted);
    await expect(async () =>
      (await evidenceCase.service.snapshot(SESSION_ID)).list({ kind: 'evidence' }),
    ).rejects.toThrow(drifted);
    await expect(async () => (await evidenceCase.service.snapshot(SESSION_ID)).list()).rejects.toThrow(drifted);
    await expect(async () =>
      (await evidenceCase.service.snapshot(SESSION_ID)).lookup().getEvidence('ev-ctx'),
    ).rejects.toThrow(drifted);
    expect((await evidenceCase.service.snapshot(SESSION_ID)).list({ kind: 'world_state' })).toHaveLength(1);
    expect((await evidenceCase.service.snapshot(SESSION_ID)).lookup().getWorldState('ws-ctx')).toMatchObject({
      worldStateId: 'ws-ctx',
    });

    const claimCase = createInvestigationHarness();
    await writeDraft(claimCase.service, 'world_state', baselineWorld('ws-claim-ctx'));
    const target = await writeDraft(claimCase.service, 'claim', observedClaim('ws-claim-ctx', 'claim-target-ctx'));
    const supporter = await writeDraft(claimCase.service, 'claim', {
      ...hypothesisClaim('ws-claim-ctx', 'claim-supports-ctx'),
      supports: ['claim-target-ctx'],
    });
    expect((await claimCase.service.snapshot(SESSION_ID)).record(supporter.manifest.artifactId).record).toMatchObject({
      claimId: 'claim-supports-ctx',
    });
    await writeDraft(claimCase.service, 'claim', observedClaim('ws-claim-ctx', 'claim-target-next'), {
      supersedes: target.manifest.artifactId,
    });
    expect((await claimCase.service.snapshot(SESSION_ID)).record(supporter.manifest.artifactId).manifest.status).toBe(
      'stale',
    );
    expect(
      (await claimCase.service.snapshot(SESSION_ID))
        .list({ kind: 'claim' })
        .find((entry) => entry.artifactId === supporter.manifest.artifactId)?.status,
    ).toBe('stale');
    await expect(async () =>
      (await claimCase.service.snapshot(SESSION_ID)).lookup().getClaim('claim-supports-ctx'),
    ).rejects.toThrow(drifted);
    expect((await claimCase.service.snapshot(SESSION_ID)).lookup().getClaim('claim-target-next')).toMatchObject({
      claimId: 'claim-target-next',
    });

    const experimentCase = createInvestigationHarness();
    const verifyNote = seedNote(experimentCase.resolver);
    await writeDraft(experimentCase.service, 'world_state', baselineWorld('ws-a'));
    await writeDraft(experimentCase.service, 'world_state', exclusiveWorld('ws-b'));
    await writeDraft(experimentCase.service, 'world_state', baselineWorld('ws-c'));
    await writeDraft(experimentCase.service, 'claim', hypothesisClaim('ws-a'));
    const verify = await writeDraft(
      experimentCase.service,
      'evidence',
      evidenceOf('ws-c', verifyNote, 'ev-verify-ctx'),
    );
    const experiment = await writeDraft(
      experimentCase.service,
      'experiment',
      recordedExperiment({
        experimentId: 'exp-ctx',
        hypothesisClaimId: 'claim-hyp',
        baselineWorldStateId: 'ws-a',
        variantWorldStateId: 'ws-b',
        restoredWorldStateId: 'ws-c',
        verifyEvidenceIds: ['ev-verify-ctx'],
      }),
    );
    expect(
      (await experimentCase.service.snapshot(SESSION_ID)).record(experiment.manifest.artifactId).record,
    ).toMatchObject({
      experimentId: 'exp-ctx',
    });
    await writeDraft(experimentCase.service, 'evidence', evidenceOf('ws-c', verifyNote, 'ev-verify-next'), {
      supersedes: verify.manifest.artifactId,
    });
    expect(
      (await experimentCase.service.snapshot(SESSION_ID)).record(experiment.manifest.artifactId).manifest.status,
    ).toBe('stale');
    expect(
      (await experimentCase.service.snapshot(SESSION_ID))
        .list({ kind: 'experiment' })
        .find((entry) => entry.artifactId === experiment.manifest.artifactId)?.status,
    ).toBe('stale');
    expect((await experimentCase.service.snapshot(SESSION_ID)).lookup().getExperiment('exp-ctx')).toBeNull();
    expect((await experimentCase.service.snapshot(SESSION_ID)).lookup().getEvidence('ev-verify-next')).toMatchObject({
      evidenceId: 'ev-verify-next',
    });
  });

  it('P1 read rejects Experiment and causal Claim when verify Evidence artifact content drifts', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    await writeDraft(service, 'world_state', baselineWorld('ws-a'));
    await writeDraft(service, 'world_state', exclusiveWorld('ws-b'));
    await writeDraft(service, 'world_state', baselineWorld('ws-c'));
    await writeDraft(service, 'claim', hypothesisClaim('ws-a'));
    const evidence = await writeDraft(service, 'evidence', evidenceOf('ws-c', note, 'ev-verify-drift'));
    const experiment = await writeDraft(
      service,
      'experiment',
      recordedExperiment({
        experimentId: 'exp-verify-drift',
        hypothesisClaimId: 'claim-hyp',
        baselineWorldStateId: 'ws-a',
        variantWorldStateId: 'ws-b',
        restoredWorldStateId: 'ws-c',
        verifyEvidenceIds: ['ev-verify-drift'],
      }),
    );
    const causal = await writeDraft(service, 'claim', {
      ...hypothesisClaim('ws-a', 'claim-causal-drift'),
      claimKind: 'causal_conclusion',
      experimentId: 'exp-verify-drift',
      epistemic: 'derived',
      verification: 'replay_counterfactual',
    });
    expect((await service.snapshot(SESSION_ID)).record(experiment.manifest.artifactId).record).toMatchObject({
      experimentId: 'exp-verify-drift',
      status: 'recorded',
    });
    expect((await service.snapshot(SESSION_ID)).record(causal.manifest.artifactId).record).toMatchObject({
      claimId: 'claim-causal-drift',
      experimentId: 'exp-verify-drift',
    });
    resolver.write(SESSION_ID, note.uri, '{"note":"drifted-without-updating-evidence"}\n', {
      mimeType: 'application/json',
    });
    const closed = /INVESTIGATION_HASH_MISMATCH|INVESTIGATION_REF_UNRESOLVED|S-CAUSAL-01|S-RDC-01|S-CTX-01/;
    await expect(async () => (await service.snapshot(SESSION_ID)).record(evidence.manifest.artifactId)).rejects.toThrow(
      closed,
    );
    await expect(async () =>
      (await service.snapshot(SESSION_ID)).record(experiment.manifest.artifactId),
    ).rejects.toThrow(closed);
    await expect(async () => (await service.snapshot(SESSION_ID)).record(causal.manifest.artifactId)).rejects.toThrow(
      closed,
    );
    await expect(async () => (await service.snapshot(SESSION_ID)).list({ kind: 'experiment' })).rejects.toThrow(closed);
    await expect(async () => (await service.snapshot(SESSION_ID)).list({ kind: 'claim' })).rejects.toThrow(closed);
    await expect(async () =>
      (await service.snapshot(SESSION_ID)).lookup().getEvidence('ev-verify-drift'),
    ).rejects.toThrow(closed);
    await expect(async () =>
      (await service.snapshot(SESSION_ID)).lookup().getExperiment('exp-verify-drift'),
    ).rejects.toThrow(closed);
    await expect(async () =>
      (await service.snapshot(SESSION_ID)).lookup().getClaim('claim-causal-drift'),
    ).rejects.toThrow(closed);
  });

  it('P1-2 read rejects ready records whose worldStateId no longer binds', async () => {
    const { resolver, service } = createInvestigationHarness();
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-bind-read'));
    await writeDraft(service, 'evidence', evidenceOf('ws-bind-read', seedNote(resolver)));
    const claim = await service.writeRecord(SESSION_ID, () => ({
      kind: 'claim',
      mission: 'debugger',
      title: 'ready bind',
      summary: 'will break worldState on disk',
      record: observedClaim('ws-bind-read', 'claim-bind-read'),
      sourceRefs: [{ artifactId: world.manifest.artifactId, expectedHash: world.contentHash }],
      status: 'ready',
    }));
    expect(claim.manifest.status).toBe('ready');
    overwriteInvestigationManifest(resolver, claim.manifest.artifactId, { worldStateId: 'ws-ghost' });
    await expect(async () => (await service.snapshot(SESSION_ID)).record(claim.manifest.artifactId)).rejects.toThrow(
      /INVESTIGATION_READY_DENIED|INVESTIGATION_INDEX_CORRUPT|INVESTIGATION_REF_UNRESOLVED/,
    );
    await expect(async () => (await service.snapshot(SESSION_ID)).lookup().getClaim('claim-bind-read')).rejects.toThrow(
      /INVESTIGATION_READY_DENIED|INVESTIGATION_INDEX_CORRUPT|INVESTIGATION_REF_UNRESOLVED/,
    );
  });

  it('P1 lookup does not return a cycle member after the root fails on the same lookup', async () => {
    const { resolver, service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-cycle'));
    plantInvestigationRecord(resolver, {
      artifactId: 'art-claim-cycle',
      kind: 'claim',
      recordType: 'ClaimRecord',
      recordKey: 'claim-cycle',
      record: {
        ...hypothesisClaim('ws-cycle', 'claim-cycle'),
        experimentId: 'exp-cycle-root',
      },
    });
    plantInvestigationRecord(resolver, {
      artifactId: 'art-exp-cycle',
      kind: 'experiment',
      recordType: 'ExperimentRecord',
      recordKey: 'exp-cycle-root',
      record: recordedExperiment({
        experimentId: 'exp-cycle-root',
        hypothesisClaimId: 'claim-cycle',
        baselineWorldStateId: 'ws-cycle-missing',
        variantWorldStateId: 'ws-cycle',
        restoredWorldStateId: 'ws-cycle',
        verifyEvidenceIds: [],
      }),
    });
    const lookup = (await service.snapshot(SESSION_ID)).lookup();
    expect(() => lookup.getExperiment('exp-cycle-root')).toThrow(/INVESTIGATION_REF_UNRESOLVED/);
    expect(() => lookup.getClaim('claim-cycle')).toThrow(/INVESTIGATION_REF_UNRESOLVED/);
  });
});

describe('verified record bodies', () => {
  const body = (text: string) => ({ text, hash: sha256Prefixed(text), truncated: false });
  const entry = (text: string) =>
    ({
      artifactId: 'claims-1',
      kind: 'claim_set',
      recordType: 'ClaimSet',
      contentHash: sha256Prefixed(text),
    }) as InvestigationIndexEntry;

  it('rejects a hash-bound body that is not a record of the type its index entry names', () => {
    const text = JSON.stringify({ items: 'claims' });
    expect(() => parseVerifiedRecordBody(entry(text), body(text))).toThrow(
      expect.objectContaining({ code: 'INVESTIGATION_SCHEMA_INVALID' }),
    );
    expect(() => parseVerifiedRecordBodyOf(entry(text), body(text), 'EvidencePack')).toThrow(
      expect.objectContaining({ code: 'INVESTIGATION_INDEX_CORRUPT' }),
    );
  });
});

describe('S-EVIDENCE-01: observed claims rest on evidence', () => {
  it('lets a draft observation wait for its evidence, and rejects it as ready until it cites a resolvable one', async () => {
    const { resolver, service } = createInvestigationHarness();
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-obs-ev'));
    const draft = await writeDraft(service, 'claim', observedClaim('ws-obs-ev', 'claim-waiting', []));
    expect((await service.snapshot(SESSION_ID)).record(draft.manifest.artifactId).record).toMatchObject({
      claimId: 'claim-waiting',
    });
    expect((await service.snapshot(SESSION_ID)).list({ kind: 'claim' })).toHaveLength(1);
    const ready = async (record: ClaimRecord) =>
      await service.writeRecord(SESSION_ID, () => ({
        kind: 'claim',
        mission: 'debugger',
        title: 'observation',
        summary: 'ready observation',
        record,
        sourceRefs: [{ artifactId: world.manifest.artifactId, expectedHash: world.contentHash }],
        status: 'ready',
      }));
    await expect(async () => await ready(observedClaim('ws-obs-ev', 'claim-uncited', []))).rejects.toThrow(
      /S-EVIDENCE-01/,
    );
    await expect(async () => await ready(observedClaim('ws-obs-ev', 'claim-dangling', ['ev-missing']))).rejects.toThrow(
      /S-EVIDENCE-01/,
    );
    await writeDraft(service, 'evidence', evidenceOf('ws-obs-ev', seedNote(resolver), 'ev-seen'));
    expect((await ready(observedClaim('ws-obs-ev', 'claim-cited', ['ev-seen']))).manifest.status).toBe('ready');
  });

  it('rejects a ready report whose conclusion projects an observation without evidence', async () => {
    const { resolver, service } = createInvestigationHarness();
    const source = await writeDraft(service, 'world_state', baselineWorld('ws-report-ev'));
    const uncited = await writeDraft(service, 'claim', observedClaim('ws-report-ev', 'claim-report-uncited', []));
    const projUncited = await writeDraft(
      service,
      'claim',
      projectClaim(uncited.record as ClaimRecord, 'claim-report-uncited-proj'),
    );
    await expect(
      async () =>
        await writeReadyReport(service, {
          mission: 'debugger',
          source,
          claimIds: [(projUncited.record as ClaimRecord).claimId],
        }),
    ).rejects.toThrow(/S-EVIDENCE-01/);
    await writeDraft(service, 'evidence', evidenceOf('ws-report-ev', seedNote(resolver), 'ev-report'));
    const cited = await writeDraft(
      service,
      'claim',
      observedClaim('ws-report-ev', 'claim-report-cited', ['ev-report']),
    );
    const projCited = await writeDraft(
      service,
      'claim',
      projectClaim(cited.record as ClaimRecord, 'claim-report-cited-proj'),
    );
    expect(
      (
        await writeReadyReport(service, {
          mission: 'debugger',
          source,
          claimIds: [(projCited.record as ClaimRecord).claimId],
        })
      ).manifest.status,
    ).toBe('ready');
  });
});
