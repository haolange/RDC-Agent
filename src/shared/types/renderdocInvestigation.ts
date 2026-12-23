import type { InvestigationFigures } from './investigationFigures';
import type { VisualReportRecord, VisualReportView } from './investigationVisualReport';
import type { KnowledgeCardType, KnowledgeRelationKind, KnowledgeScope } from './knowledge';

/**
 * Vertical Session Artifact schema for RenderDoc investigation.
 * Namespace `rdc.investigation` — Session Artifact only.
 * Do not write these fields into TaskRecord / AgentManifestDefinition / ConversationMessage.
 */

export const INVESTIGATION_MISSIONS = ['debugger', 'analyzer', 'optimizer'] as const;
export type InvestigationMission = (typeof INVESTIGATION_MISSIONS)[number];

export const INVESTIGATION_VERIFICATION_TARGETS = ['causal_counterfactual', 'observed_evidence'] as const;
export type InvestigationVerificationTarget = (typeof INVESTIGATION_VERIFICATION_TARGETS)[number];

export function defaultVerificationTarget(mission: InvestigationMission): InvestigationVerificationTarget {
  return mission === 'analyzer' ? 'observed_evidence' : 'causal_counterfactual';
}

/** What an investigation hands over beside its report, once its plan lists it. */
export const INVESTIGATION_DELIVERABLES = ['visual_report'] as const;
export type InvestigationDeliverable = (typeof INVESTIGATION_DELIVERABLES)[number];

/**
 * The user's standing choice per deliverable. `auto`: the plan lists it when the request asks for it; `required`: every
 * investigation plan lists it.
 */
export const DELIVERABLE_POLICIES = ['auto', 'required'] as const;
export type DeliverablePolicy = (typeof DELIVERABLE_POLICIES)[number];

export const EPISTEMIC_STATUSES = ['unknown', 'inferred', 'derived', 'observed'] as const;
export type EpistemicStatus = (typeof EPISTEMIC_STATUSES)[number];

export const CONFIDENCE_LEVELS = ['exact', 'strong', 'probable', 'speculative'] as const;
type ConfidenceLevel = (typeof CONFIDENCE_LEVELS)[number];

export const VERIFICATION_LEVELS = [
  'observed',
  'reconstructed',
  'differential_supported',
  'replay_counterfactual',
  'runtime_counterfactual',
  'cross_scene',
  'cross_device',
  'expert_reviewed',
] as const;
export type VerificationLevel = (typeof VERIFICATION_LEVELS)[number];

export const WORLD_STATE_KINDS = ['baseline', 'experiment', 'restored_baseline', 'unknown'] as const;
type WorldStateKind = (typeof WORLD_STATE_KINDS)[number];

export const WORLD_STATE_VALIDITIES = ['valid', 'stale', 'polluted', 'unknown'] as const;
type WorldStateValidity = (typeof WORLD_STATE_VALIDITIES)[number];

export const CLAIM_KINDS = [
  'observed_fact',
  'derived_structure',
  'semantic_inference',
  'hypothesis',
  'causal_conclusion',
  'optimization_recommendation',
  'limitation',
] as const;
export type ClaimKind = (typeof CLAIM_KINDS)[number];

export const CLAIM_PROJECTION_KINDS = ['compact', 'report', 'view'] as const;
type ClaimProjectionKind = (typeof CLAIM_PROJECTION_KINDS)[number];

export const CLAIM_DECISIONS = ['accept', 'reject', 'downgrade', 'defer'] as const;
type ClaimDecisionVerdict = (typeof CLAIM_DECISIONS)[number];

export const EXPERIMENT_STATUSES = [
  'designed',
  'running',
  'recorded',
  'rolled_back',
  'failed',
  'aborted',
  'polluted',
] as const;
export type ExperimentStatus = (typeof EXPERIMENT_STATUSES)[number];

export const EXPERIMENT_PROTOCOLS = ['A-B-A', 'ABABAB'] as const;
type ExperimentProtocolKind = (typeof EXPERIMENT_PROTOCOLS)[number];

export const EXPERIMENT_ACTION_CLASSES = ['C', 'R', 'E'] as const;
type ExperimentActionClass = (typeof EXPERIMENT_ACTION_CLASSES)[number];

export const CHALLENGE_TARGET_TYPES = ['claim', 'evidence', 'experiment'] as const;
type ChallengeTargetType = (typeof CHALLENGE_TARGET_TYPES)[number];

export const CHALLENGE_KINDS = [
  'contradiction',
  'missing_evidence',
  'alternative',
  'scope',
  'unknown',
  'methodology',
] as const;
type ChallengeKind = (typeof CHALLENGE_KINDS)[number];

export const CHALLENGE_STATUSES = ['open', 'resolved', 'wont_fix'] as const;
type ChallengeStatus = (typeof CHALLENGE_STATUSES)[number];

export const INVESTIGATION_ARTIFACT_KINDS = [
  'world_state',
  'evidence',
  'evidence_pack',
  'claim',
  'claim_set',
  'experiment',
  'challenge',
  'checkpoint',
  'report',
  'visual_report',
  'knowledge_proposal',
] as const;
export type InvestigationArtifactKind = (typeof INVESTIGATION_ARTIFACT_KINDS)[number];

export const INVESTIGATION_ARTIFACT_STATUSES = ['draft', 'ready', 'stale', 'failed', 'superseded'] as const;
export type InvestigationArtifactStatus = (typeof INVESTIGATION_ARTIFACT_STATUSES)[number];

export const INVESTIGATION_RECORD_TYPES = [
  'WorldState',
  'EvidenceRecord',
  'EvidencePack',
  'ClaimRecord',
  'ClaimSet',
  'ExperimentRecord',
  'ChallengeRecord',
  'MissionCheckpoint',
  'InvestigationReport',
  'VisualReport',
  'KnowledgeProposal',
] as const;
export type InvestigationRecordType = (typeof INVESTIGATION_RECORD_TYPES)[number];

export const EVIDENCE_SOURCE_KINDS = ['tool', 'human', 'external_document'] as const;
type EvidenceSourceKind = (typeof EVIDENCE_SOURCE_KINDS)[number];

export const EVIDENCE_OBSERVATION_KINDS = [
  'image_compare',
  'spirv_slice',
  'timing',
  'pixel_history',
  'mesh',
  'resource',
  'other',
] as const;
type EvidenceObservationKind = (typeof EVIDENCE_OBSERVATION_KINDS)[number];

export const EVIDENCE_STRENGTHS = ['strong', 'moderate', 'weak', 'none'] as const;
type EvidenceStrength = (typeof EVIDENCE_STRENGTHS)[number];

export const EVIDENCE_REGION_KINDS = ['pixel', 'event', 'resource'] as const;
type EvidenceRegionKind = (typeof EVIDENCE_REGION_KINDS)[number];

interface WorldStateReplay {
  adapter: string;
  driver: string;
  device: string;
}

interface WorldStateShaderReplacement {
  shaderId: string;
  replacementRef: string;
}

interface WorldStatePatch {
  patchId: string;
  summary: string;
}

interface WorldStateFocus {
  event?: string;
  resource?: string;
  pixel?: { x: number; y: number };
  subresource?: string;
}

interface WorldStateBenchmark {
  warmup: number;
  resolution: string;
  vsync: boolean | { status: 'unverified'; reason: string };
  samplingProtocol: string;
}

interface WorldStateBenchmarkNotMeasured {
  status: 'not_measured';
  reason: string;
}

export interface WorldState {
  worldStateId: string;
  kind: WorldStateKind;
  captureRef: string;
  replay: WorldStateReplay;
  shaderReplacement: WorldStateShaderReplacement | null;
  patchStack: WorldStatePatch[];
  focus: WorldStateFocus;
  benchmark: WorldStateBenchmark | WorldStateBenchmarkNotMeasured;
  validity: WorldStateValidity;
}

interface EvidenceSource {
  kind: EvidenceSourceKind;
  name: string;
  parameterFingerprint: string;
}

export interface InvestigationContentRef {
  uri: string;
  expectedHash: string;
}

interface EvidenceRegion {
  kind: EvidenceRegionKind;
  spec: string;
}

export interface EvidenceRecord {
  evidenceId: string;
  mission: InvestigationMission;
  observationKind: EvidenceObservationKind;
  summary: string;
  epistemicStatus: EpistemicStatus;
  worldStateId: string;
  source: EvidenceSource;
  artifactRefs: InvestigationContentRef[];
  taskRef?: string;
  claimIds: string[];
  experimentId?: string | null;
  region?: EvidenceRegion;
  strength: EvidenceStrength;
  stale: boolean;
}

export interface EvidencePack {
  items: EvidenceRecord[];
}

export interface CompactProvenanceEntry {
  sourceClaimId: string;
  sourceEpistemicStatus: EpistemicStatus;
  sourceVerificationLevel: VerificationLevel;
}

interface InvestigationClaimScope {
  capture?: string;
  eventId?: string;
  resourceId?: string;
  pass?: string;
  device?: string;
  api?: string;
  notes?: string;
}

interface ClaimRootCause {
  trigger: string;
  faultLocation: string;
  failureMechanism: string;
  propagation: string;
  manifestation: string;
  scope: string;
  counterfactualEvidence: string;
}

interface ClaimDecision {
  verdict: ClaimDecisionVerdict;
  reason: string;
  challengeId?: string;
}

/** Lines of a raw artifact a Claim rests on, numbered as artifact_read shows them; its Evidence pins the hash. */
export interface ClaimCitation {
  uri: string;
  textPointer?: string;
  lineStart: number;
  lineEnd: number;
}

export interface ClaimRecord {
  claimId: string;
  claimKind: ClaimKind;
  statement: string;
  epistemic: EpistemicStatus;
  confidence: ConfidenceLevel;
  verification: VerificationLevel;
  worldStateId: string;
  experimentId: string | null;
  declaresCounterfactual: boolean;
  /** EvidenceRecord.evidenceId values the claim rests on; required (at least one) for a non-projected observed claim. */
  evidenceIds?: string[];
  citations?: ClaimCitation[];
  supports?: string[];
  contradicts?: string[];
  scope: InvestigationClaimScope;
  rootCause?: ClaimRootCause;
  decision?: ClaimDecision;
  projectionKind?: ClaimProjectionKind | null;
  compactProvenance?: CompactProvenanceEntry[] | null;
}

export interface ClaimSet {
  items: ClaimRecord[];
}

interface ExperimentIntervention {
  type: string;
  payload: Record<string, unknown>;
}

interface ExperimentProtocol {
  kind: ExperimentProtocolKind;
  warmup: number;
  noiseThreshold: number;
}

interface ExperimentMetric {
  name: string;
  kind: string;
  unit?: string;
}

interface ExperimentVisualValidation {
  before?: string;
  after?: string;
  diff?: string;
  region?: string;
}

interface ExperimentResult {
  summary: string;
  accepted: boolean;
}

interface ExperimentRollback {
  executed: boolean;
  baselineRestored: boolean;
  verifyEvidenceIds: string[];
}

export interface ExperimentRecord {
  /** Main-signed native execution receipts; required once the experiment closes (`recorded` / `rolled_back`). */
  executionEvidence?: Record<
    'baseline' | 'intervention' | 'variant' | 'rollback' | 'restored',
    InvestigationContentRef
  >;
  experimentId: string;
  hypothesisClaimId: string;
  intervention: ExperimentIntervention;
  baselineWorldStateId: string;
  /** Measured states; required once the experiment closes (`recorded` / `rolled_back`). */
  variantWorldStateId?: string;
  restoredWorldStateId?: string;
  controlledVariables: string[];
  changedVariables: string[];
  metrics: ExperimentMetric[];
  protocol: ExperimentProtocol;
  visualValidation?: ExperimentVisualValidation;
  result?: ExperimentResult;
  rollback: ExperimentRollback;
  actionClass?: ExperimentActionClass;
  status: ExperimentStatus;
}

interface ChallengeTargetRef {
  type: ChallengeTargetType;
  id: string;
}

/** Why an open Challenge blocks: the result that would overturn or rewrite a stated conclusion, or how the user's next step changes. At least one is present. */
export interface ChallengeImpact {
  overturns?: string;
  nextStep?: string;
}

export interface ChallengeRecord {
  challengeId: string;
  targetRef: ChallengeTargetRef;
  challengeKind: ChallengeKind;
  statement: string;
  requiredFollowUp?: string;
  /** Required while open: a gap that cannot name what it would change is a note, not a Challenge. */
  impact?: ChallengeImpact;
  status: ChallengeStatus;
  resolutionClaimId?: string;
  /** Required for wont_fix: why the gap is left as it is. */
  resolutionNote?: string;
}

export interface WaivedCheckRecord {
  check: string;
  reason: string;
  userMessageId: string;
}

export interface MissionCheckpoint {
  checkpointId: string;
  goal: string;
  planVersion: string;
  established: string[];
  rejected: string[];
  completedExperiments: string[];
  waivedChecks?: WaivedCheckRecord[];
  reasonForReplan?: string;
  currentWorldStateId: string;
  criticalArtifactRefs: string[];
  unresolvedFrontier?: string;
}

export const REPORT_CANDIDATE_STATUSES = ['none', 'session-created', 'not-requested'] as const;
type ReportCandidateStatus = (typeof REPORT_CANDIDATE_STATUSES)[number];

export interface InvestigationReportContract {
  conclusion: string;
  evidence: string;
  verification: string;
  limitations: string;
  status: string;
  links: string;
  artifactIds: string[];
  candidateStatus: ReportCandidateStatus;
}

export interface InvestigationReport {
  title: string;
  mission: InvestigationMission;
  summary: string;
  claimIds: string[];
  evidenceIds: string[];
  experimentIds: string[];
  waivedChecks?: WaivedCheckRecord[];
  reportContract?: InvestigationReportContract;
}

/** How a distilled item relates to the Knowledge that already exists. */
export const KNOWLEDGE_PROPOSAL_ACTIONS = [
  'add',
  'extend',
  'narrow',
  'correct',
  'merge',
  'conflict',
  'retire',
] as const;
export type KnowledgeProposalAction = (typeof KNOWLEDGE_PROPOSAL_ACTIONS)[number];

/** A path that failed, written so a later investigation knows when it is worth trying again. */
export interface KnowledgeProposalNegative {
  when: string;
  whatFailed: string;
  why: string;
  evidence: string;
  doNotRetryUnless: string;
}

export interface KnowledgeProposalItem {
  action: KnowledgeProposalAction;
  type: KnowledgeCardType;
  title: string;
  body: string;
  rationale: string;
  scope: KnowledgeScope;
  verification: { level: VerificationLevel; note: string };
  /** Session records and tool results the item rests on, each at the version that was read. */
  sourceRefs: InvestigationContentRef[];
  /** Existing cards the item extends, narrows, corrects, merges, conflicts with or retires, at the version compared. */
  relatedCards: Array<{ cardId: string; contentHash: string; relation: KnowledgeRelationKind }>;
  negative?: KnowledgeProposalNegative;
}

/**
 * Reusable Knowledge distilled from one investigation: an ordinary session record, not a Candidate. The user turns an
 * item into a Candidate for review; nothing here is written to a Knowledge space.
 */
export interface KnowledgeProposal {
  items: KnowledgeProposalItem[];
}

export interface ArtifactSourceRef {
  artifactId: string;
  expectedHash: string;
}

export interface InvestigationArtifactManifest {
  artifactId: string;
  mission: InvestigationMission;
  kind: InvestigationArtifactKind;
  status: InvestigationArtifactStatus;
  title: string;
  summary: string;
  contentRef: string;
  sourceRefs: ArtifactSourceRef[];
  contentHash: string;
  recordType: InvestigationRecordType;
  worldStateId?: string;
  supersedes?: string;
  createdAt: string;
}

export type InvestigationRecord =
  | WorldState
  | EvidenceRecord
  | EvidencePack
  | ClaimRecord
  | ClaimSet
  | ExperimentRecord
  | ChallengeRecord
  | MissionCheckpoint
  | InvestigationReport
  | VisualReportRecord
  | KnowledgeProposal;

export function bareInvestigationHash(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^sha256:/, '');
}

/** A link to the exact record bytes in the reader's current session. */
export function investigationRecordLink(uri: string, hash: string): string {
  return `${uri}#${hash}`;
}

export const INVESTIGATION_OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function parseInvestigationRecordLink(link: string): { artifactId: string; contentHash: string } | null {
  const match = /^session:\/\/investigation\/records\/([^/#?]+)\.json#(sha256:[a-fA-F0-9]{64})$/.exec(link);
  return match && INVESTIGATION_OPAQUE_ID.test(match[1]!) ? { artifactId: match[1]!, contentHash: match[2]! } : null;
}

type InvestigationReadIpcStatus = 'ready' | 'degraded' | 'error' | 'hash-mismatch';

export interface InvestigationReadRequest {
  sessionId: string;
  artifactId: string;
  expectedHash: string;
}

export interface InvestigationReadIpcResult {
  ok: boolean;
  status: InvestigationReadIpcStatus;
  error?: string;
  errorCode?: string;
  manifest?: InvestigationArtifactManifest;
  record?: InvestigationRecord;
  /** A report's claims, experiments and evidence as the session holds them; records that no longer resolve are counted. */
  resolvedReport?: ResolvedInvestigationReport;
  /** Images, receipt phases and measured values main derived for a report, Experiment, Evidence or EvidencePack. */
  figures?: InvestigationFigures;
  /**
   * The visual report drawn from this record: a visual report's own blocks, or for a report the latest ready visual
   * report bound to exactly this version.
   */
  visualReport?: VisualReportView;
  contentHash?: string;
}

export interface ResolvedInvestigationReport {
  claims: ClaimRecord[];
  experiments: ExperimentRecord[];
  /** The report's own evidence and the evidence its resolved claims rest on, each once. */
  evidence: EvidenceRecord[];
  missing: { claims: number; experiments: number; evidence: number };
}
