import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  type ArtifactSourceRef,
  type ChallengeRecord,
  type ClaimRecord,
  type EvidenceRecord,
  type ExperimentRecord,
  type InvestigationArtifactKind,
  type InvestigationMission,
  type InvestigationReport,
  type InvestigationReportContract,
  type MissionCheckpoint,
  type WorldState,
} from '@shared/types/renderdocInvestigation';
import { formatSessionArtifactUri } from '../sessions/artifacts/sessionArtifactContract';
import { formatInvestigationContentHash } from '../investigation/investigationHash';
import { SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';
import { GpuExecutionReceipts } from '../gpu-tool/GpuExecutionReceipts';
import { serializeInvestigationJson } from '../investigation/investigationHash';
import { InvestigationArtifactService } from '../investigation/InvestigationArtifactService';
import { seedExecutionEvidence } from './investigationExecutionFixtures';
import type { InvestigationArtifactServiceDeps } from '../investigation/investigationArtifactWrite';
import type { InvestigationPlanContract } from '../sessions/run/investigationPlanContract';

const receiptStores = new WeakMap<InvestigationArtifactService, GpuExecutionReceipts>();
export const SESSION_ID = 'inv-session';
export const SESSION_B_ID = 'inv-session-b';

/** The obligations every frozen investigation contract carries; tests spread them into a contract literal. */
export const CONTRACT_OBLIGATIONS: Pick<InvestigationPlanContract, 'requiredOutputs' | 'independentReview'> = {
  requiredOutputs: [{ key: 'answer', kind: 'text', description: 'The answer to the user question.' }],
  independentReview: { profileId: 'verifier' },
};

export function createInvestigationHarness(
  prefix = 'gpu-inv-',
  extras: Partial<InvestigationArtifactServiceDeps> & { sessionId?: string } = {},
) {
  const sessionId = extras.sessionId ?? SESSION_ID;
  const sessionPath = mkdtempSync(path.join(tmpdir(), prefix));
  const resolver = new SessionArtifactResolver({
    resolveSessionPath: (id) => (id === sessionId ? sessionPath : null),
  });
  const receiptStore = new GpuExecutionReceipts(resolver, () => 'test-receipt-key');
  const service = new InvestigationArtifactService({
    resolver,
    receiptStore,
    now: () => new Date('2026-09-01T00:00:00.000Z'),
    ...extras,
  });
  receiptStores.set(service, receiptStore);
  return { sessionPath, resolver, service, sessionId };
}

export function reopenInvestigationHarness(
  sessionPath: string,
  extras: Partial<InvestigationArtifactServiceDeps> & { sessionId?: string } = {},
) {
  const sessionId = extras.sessionId ?? SESSION_ID;
  const resolver = new SessionArtifactResolver({
    resolveSessionPath: (id) => (id === sessionId ? sessionPath : null),
  });
  const receiptStore = new GpuExecutionReceipts(resolver, () => 'test-receipt-key');
  const service = new InvestigationArtifactService({
    resolver,
    receiptStore,
    now: () => new Date('2026-09-01T00:00:00.000Z'),
    ...extras,
  });
  receiptStores.set(service, receiptStore);
  return { sessionPath, resolver, service, sessionId };
}

export function createMultiSessionInvestigationHarness(ids: string[] = [SESSION_ID, SESSION_B_ID]) {
  const paths = Object.fromEntries(ids.map((id) => [id, mkdtempSync(path.join(tmpdir(), `gpu-inv-${id}-`))]));
  const resolver = new SessionArtifactResolver({
    resolveSessionPath: (id) => paths[id] ?? null,
  });
  const receiptStore = new GpuExecutionReceipts(resolver, () => 'test-receipt-key');
  const service = new InvestigationArtifactService({
    resolver,
    receiptStore,
    now: () => new Date('2026-09-01T00:00:00.000Z'),
  });
  receiptStores.set(service, receiptStore);
  return { paths, resolver, service };
}

const readStoredJson = (resolver: SessionArtifactResolver, uri: string): unknown =>
  JSON.parse(resolver.loadSync(SESSION_ID, uri).bytes.toString('utf8'));

export function seedNote(resolver: SessionArtifactResolver, text = '{"note":true}') {
  const uri = formatSessionArtifactUri('investigation', 'seeds/note.json');
  const written = resolver.write(SESSION_ID, uri, `${text}\n`, { mimeType: 'application/json' });
  return { uri, hash: formatInvestigationContentHash(written.hash), bareHash: written.hash };
}

export function baselineWorld(id = 'ws-baseline'): WorldState {
  return {
    worldStateId: id,
    kind: 'baseline',
    captureRef: 'captures/sample.rdc',
    replay: { adapter: 'vk', driver: 'adreno', device: 'device-0' },
    shaderReplacement: null,
    patchStack: [],
    focus: { event: 'E1' },
    benchmark: { warmup: 3, resolution: '1920x1080', vsync: false, samplingProtocol: 'median-of-3' },
    validity: 'valid',
  };
}

export function exclusiveWorld(id: string, mutated = false): WorldState {
  return {
    ...baselineWorld(id),
    kind: 'experiment',
    replay: { adapter: 'vk', driver: 'adreno', device: 'device-0' },
    shaderReplacement: mutated ? { shaderId: 'ps-0', replacementRef: 'shaders/ps-patched.spv' } : null,
    patchStack: mutated ? [{ patchId: 'p1', summary: 'replace PS' }] : [],
  };
}

export function hypothesisClaim(worldStateId: string, claimId = 'claim-hyp'): ClaimRecord {
  return {
    claimId,
    claimKind: 'hypothesis',
    statement: 'The pixel error is caused by the patched shader.',
    epistemic: 'inferred',
    confidence: 'probable',
    verification: 'reconstructed',
    worldStateId,
    experimentId: null,
    declaresCounterfactual: false,
    scope: { capture: 'sample', eventId: 'E1' },
    projectionKind: null,
    compactProvenance: null,
  };
}

export function derivedStructureClaim(worldStateId: string, claimId = 'claim-derived'): ClaimRecord {
  return {
    ...hypothesisClaim(worldStateId, claimId),
    claimKind: 'derived_structure',
    statement: 'Pass P0 consumes RT0 written by event E2.',
    epistemic: 'derived',
    confidence: 'strong',
    verification: 'reconstructed',
  };
}

/** An observation cites the Evidence it rests on; `evidenceOf()` writes `ev-1` by default. */
export function observedClaim(
  worldStateId: string,
  claimId = 'claim-obs',
  evidenceIds: string[] = ['ev-1'],
): ClaimRecord {
  return {
    ...hypothesisClaim(worldStateId, claimId),
    claimKind: 'observed_fact',
    statement: 'The present color is magenta.',
    epistemic: 'observed',
    confidence: 'exact',
    verification: 'observed',
    evidenceIds,
  };
}

export function evidenceOf(
  worldStateId: string,
  artifact: { uri: string; hash: string },
  evidenceId = 'ev-1',
): EvidenceRecord {
  return {
    evidenceId,
    mission: 'debugger',
    observationKind: 'image_compare',
    summary: 'Before/after color mismatch',
    epistemicStatus: 'observed',
    worldStateId,
    source: { kind: 'tool', name: 'image_compare', parameterFingerprint: 'fp-1' },
    artifactRefs: [{ uri: artifact.uri, expectedHash: artifact.hash }],
    claimIds: [],
    strength: 'strong',
    stale: false,
  };
}

export function recordedExperiment(input: {
  experimentId?: string;
  hypothesisClaimId: string;
  baselineWorldStateId: string;
  variantWorldStateId: string;
  restoredWorldStateId: string;
  verifyEvidenceIds: string[];
  interventionType?: string;
  status?: ExperimentRecord['status'];
  executed?: boolean;
  baselineRestored?: boolean;
  actionClass?: ExperimentRecord['actionClass'];
  visualValidation?: ExperimentRecord['visualValidation'];
  protocolKind?: ExperimentRecord['protocol']['kind'];
}): ExperimentRecord {
  return {
    experimentId: input.experimentId ?? 'exp-1',
    hypothesisClaimId: input.hypothesisClaimId,
    intervention: { type: input.interventionType ?? 'shader_replace', payload: { shaderId: 'ps-0' } },
    baselineWorldStateId: input.baselineWorldStateId,
    variantWorldStateId: input.variantWorldStateId,
    restoredWorldStateId: input.restoredWorldStateId,
    controlledVariables: ['resolution', 'vsync'],
    changedVariables: ['pixel-shader'],
    metrics: [{ name: 'present-delta', kind: 'visual' }],
    protocol: { kind: input.protocolKind ?? 'A-B-A', warmup: 3, noiseThreshold: 0.02 },
    result: { summary: 'delta confirmed', accepted: true },
    rollback: {
      executed: input.executed ?? true,
      baselineRestored: input.baselineRestored ?? true,
      verifyEvidenceIds: input.verifyEvidenceIds,
    },
    status: input.status ?? 'recorded',
    ...(input.visualValidation ? { visualValidation: input.visualValidation } : {}),
    ...(input.actionClass ? { actionClass: input.actionClass } : {}),
  };
}

/** One gap per Mission, each with the impact its Mission would name: Analyzer can only overturn, Optimizer only redirect. */
const MISSION_CHALLENGES = {
  debugger: {
    statement: 'The claim needs a distinguishing follow-up.',
    requiredFollowUp: 'Collect the first diverging event color.',
    impact: {
      overturns: 'A diverging color before the claimed event would move the first bad event earlier.',
      nextStep: 'The fix would target the earlier pass instead.',
    },
  },
  analyzer: {
    statement: 'Only one writer of the shadow atlas was checked.',
    requiredFollowUp: 'List every pass that binds the atlas as a render target.',
    impact: { overturns: 'A second writer would make the single-producer relation wrong.' },
  },
  optimizer: {
    statement: 'The measured saving was not compared with the baseline noise floor.',
    requiredFollowUp: 'Repeat the baseline five times and compare the spread with the saving.',
    impact: { nextStep: 'Inside the noise floor, the user keeps the LOD bias and looks at the overdraw pass instead.' },
  },
} satisfies Record<string, Pick<ChallengeRecord, 'statement' | 'requiredFollowUp' | 'impact'>>;

export function sampleChallenge(input: {
  challengeId?: string;
  mission?: keyof typeof MISSION_CHALLENGES;
  targetType?: ChallengeRecord['targetRef']['type'];
  targetId: string;
  challengeKind?: ChallengeRecord['challengeKind'];
  requiredFollowUp?: string;
  status?: ChallengeRecord['status'];
  resolutionClaimId?: string;
  resolutionNote?: string;
}): ChallengeRecord {
  const status = input.status ?? 'open';
  const shape = MISSION_CHALLENGES[input.mission ?? 'debugger'];
  return {
    challengeId: input.challengeId ?? 'ch-1',
    targetRef: { type: input.targetType ?? 'claim', id: input.targetId },
    challengeKind: input.challengeKind ?? 'missing_evidence',
    statement: shape.statement,
    requiredFollowUp: input.requiredFollowUp ?? shape.requiredFollowUp,
    impact: shape.impact,
    status,
    resolutionClaimId: input.resolutionClaimId,
    ...(status === 'wont_fix' ? { resolutionNote: input.resolutionNote ?? 'Outside the approved capture.' } : {}),
  };
}

export function sampleCheckpoint(input: {
  checkpointId?: string;
  established?: string[];
  rejected?: string[];
  completedExperiments?: string[];
  currentWorldStateId: string;
  criticalArtifactRefs?: string[];
  reasonForReplan?: string;
}): MissionCheckpoint {
  return {
    checkpointId: input.checkpointId ?? 'cp-1',
    goal: 'Locate the first bad event and a qualifying counterfactual.',
    planVersion: 'plan-revised',
    established: input.established ?? [],
    rejected: input.rejected ?? [],
    completedExperiments: input.completedExperiments ?? [],
    reasonForReplan: input.reasonForReplan,
    currentWorldStateId: input.currentWorldStateId,
    criticalArtifactRefs: input.criticalArtifactRefs ?? [],
    unresolvedFrontier: 'Need a distinguishing experiment.',
  };
}

export function sampleReportContract(
  artifactIds: string[],
  extras: Partial<InvestigationReportContract> = {},
): InvestigationReportContract {
  return {
    conclusion: 'Projected conclusion with explicit limitations.',
    evidence: 'Linked evidence artifacts are dereferenceable.',
    verification: 'Compact provenance is closed and not upgraded.',
    limitations: 'Fixture report; no runtime counterfactual beyond cited experiments.',
    status: 'Complete',
    links: `Linked investigation artifacts: ${artifactIds.join(', ')}.`,
    artifactIds,
    candidateStatus: 'none',
    ...extras,
  };
}

export function sampleReport(input: {
  claimIds: string[];
  evidenceIds?: string[];
  experimentIds?: string[];
  mission?: InvestigationMission;
  reportContract?: InvestigationReportContract;
}): InvestigationReport {
  return {
    title: 'Investigation report',
    mission: input.mission ?? 'debugger',
    summary: 'Investigation report summary',
    claimIds: input.claimIds,
    evidenceIds: input.evidenceIds ?? [],
    experimentIds: input.experimentIds ?? [],
    reportContract: input.reportContract,
  };
}

export function writeDraft(
  service: InvestigationArtifactService,
  kind: string,
  record: unknown,
  extras: Partial<{
    title: string;
    summary: string;
    worldStateId: string;
    artifactId: string;
    supersedes: string;
    sourceRefs: ArtifactSourceRef[];
    status: 'draft' | 'ready';
    mission: 'debugger' | 'analyzer' | 'optimizer';
  }> = {},
) {
  if (kind === 'experiment' && receiptStores.has(service)) {
    const experiment = record as ExperimentRecord;
    if (!experiment.executionEvidence)
      record = {
        ...experiment,
        executionEvidence: seedExecutionEvidence(receiptStores.get(service)!, SESSION_ID, experiment.experimentId),
      };
  }
  return service.writeRecord(SESSION_ID, () => ({
    kind,
    mission: extras.mission ?? 'debugger',
    title: extras.title ?? kind,
    summary: extras.summary ?? kind,
    record,
    worldStateId: extras.worldStateId,
    artifactId: extras.artifactId,
    supersedes: extras.supersedes,
    sourceRefs: extras.sourceRefs,
    status: extras.status ?? 'draft',
  }));
}

export function plantInvestigationRecord(
  resolver: SessionArtifactResolver,
  input: {
    artifactId: string;
    kind: InvestigationArtifactKind;
    recordType: string;
    recordKey: string;
    record: unknown;
  },
): void {
  const contentUri = formatSessionArtifactUri('investigation', `records/${input.artifactId}.json`);
  const manifestUri = formatSessionArtifactUri('investigation', `manifests/${input.artifactId}.json`);
  const indexUri = formatSessionArtifactUri('investigation', 'index.json');
  const written = resolver.write(SESSION_ID, contentUri, serializeInvestigationJson(input.record), {
    mimeType: 'application/json',
  });
  const contentHash = formatInvestigationContentHash(written.hash);
  resolver.write(
    SESSION_ID,
    manifestUri,
    serializeInvestigationJson({
      artifactId: input.artifactId,
      mission: 'debugger',
      kind: input.kind,
      status: 'draft',
      title: input.kind,
      summary: input.kind,
      contentRef: contentUri,
      sourceRefs: [],
      contentHash,
      recordType: input.recordType,
      createdAt: '2026-09-01T00:00:00.000Z',
    }),
    { mimeType: 'application/json' },
  );
  let artifacts: Array<Record<string, unknown>> = [];
  try {
    const parsed = readStoredJson(resolver, indexUri) as { artifacts?: Array<Record<string, unknown>> };
    if (Array.isArray(parsed.artifacts)) artifacts = parsed.artifacts;
  } catch {
    artifacts = [];
  }
  artifacts.push({
    artifactId: input.artifactId,
    kind: input.kind,
    recordType: input.recordType,
    status: 'draft',
    contentUri,
    manifestUri,
    contentHash,
    createdAt: '2026-09-01T00:00:00.000Z',
    recordKey: input.recordKey,
  });
  resolver.write(SESSION_ID, indexUri, serializeInvestigationJson({ artifacts }), { mimeType: 'application/json' });
}

export function overwriteInvestigationRecordBody(
  resolver: SessionArtifactResolver,
  artifactId: string,
  record: unknown,
): void {
  const contentUri = formatSessionArtifactUri('investigation', `records/${artifactId}.json`);
  resolver.write(SESSION_ID, contentUri, serializeInvestigationJson(record), { mimeType: 'application/json' });
}

/** Replace a stored body and carry its new hash into the manifest and index, as a record an earlier format wrote. */
export function replaceInvestigationRecordBody(
  resolver: SessionArtifactResolver,
  artifactId: string,
  record: unknown,
): void {
  const contentUri = formatSessionArtifactUri('investigation', `records/${artifactId}.json`);
  const indexUri = formatSessionArtifactUri('investigation', 'index.json');
  const written = resolver.write(SESSION_ID, contentUri, serializeInvestigationJson(record), {
    mimeType: 'application/json',
  });
  const contentHash = formatInvestigationContentHash(written.hash);
  overwriteInvestigationManifest(resolver, artifactId, { contentHash });
  const index = readStoredJson(resolver, indexUri) as {
    artifacts: Array<Record<string, unknown>>;
  };
  resolver.write(
    SESSION_ID,
    indexUri,
    serializeInvestigationJson({
      artifacts: index.artifacts.map((entry) => (entry.artifactId === artifactId ? { ...entry, contentHash } : entry)),
    }),
    { mimeType: 'application/json' },
  );
}

export function overwriteInvestigationManifest(
  resolver: SessionArtifactResolver,
  artifactId: string,
  patch: Record<string, unknown>,
): void {
  const manifestUri = formatSessionArtifactUri('investigation', `manifests/${artifactId}.json`);
  const manifest = readStoredJson(resolver, manifestUri) as Record<string, unknown>;
  resolver.write(
    SESSION_ID,
    manifestUri,
    serializeInvestigationJson({
      ...manifest,
      ...patch,
    }),
    { mimeType: 'application/json' },
  );
}

export function forceReadyEmptySourceRefs(resolver: SessionArtifactResolver, artifactId: string): void {
  const manifestUri = formatSessionArtifactUri('investigation', `manifests/${artifactId}.json`);
  const indexUri = formatSessionArtifactUri('investigation', 'index.json');
  const manifest = readStoredJson(resolver, manifestUri) as Record<string, unknown>;
  resolver.write(
    SESSION_ID,
    manifestUri,
    serializeInvestigationJson({
      ...manifest,
      status: 'ready',
      sourceRefs: [],
    }),
    { mimeType: 'application/json' },
  );
  const index = readStoredJson(resolver, indexUri) as {
    artifacts: Array<Record<string, unknown>>;
  };
  resolver.write(
    SESSION_ID,
    indexUri,
    serializeInvestigationJson({
      ...index,
      artifacts: index.artifacts.map((entry) =>
        entry.artifactId === artifactId ? { ...entry, status: 'ready' } : entry,
      ),
    }),
    { mimeType: 'application/json' },
  );
}

export function projectClaim(source: ClaimRecord, claimId: string): ClaimRecord {
  return {
    ...source,
    claimId,
    projectionKind: 'report',
    compactProvenance: [
      {
        sourceClaimId: source.claimId,
        sourceEpistemicStatus: source.epistemic,
        sourceVerificationLevel: source.verification,
      },
    ],
  };
}

export function writeReadyReport(
  service: InvestigationArtifactService,
  input: {
    mission: InvestigationMission;
    source: { manifest: { artifactId: string }; contentHash: string };
    claimIds: string[];
    evidenceIds?: string[];
    experimentIds?: string[];
    reportContract?: InvestigationReportContract;
  },
) {
  const sourceId = input.source.manifest.artifactId;
  return service.writeRecord(SESSION_ID, () => ({
    kind: 'report',
    mission: input.mission,
    title: `${input.mission} report`,
    summary: 'Ready completion report',
    record: sampleReport({
      mission: input.mission,
      claimIds: input.claimIds,
      evidenceIds: input.evidenceIds,
      experimentIds: input.experimentIds,
      reportContract: input.reportContract ?? sampleReportContract([sourceId]),
    }),
    sourceRefs: [{ artifactId: sourceId, expectedHash: input.source.contentHash }],
    status: 'ready',
  }));
}
