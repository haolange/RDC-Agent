import { z, type ZodType } from 'zod';
import {
  CHALLENGE_KINDS,
  CHALLENGE_STATUSES,
  CHALLENGE_TARGET_TYPES,
  CLAIM_DECISIONS,
  CLAIM_KINDS,
  CLAIM_PROJECTION_KINDS,
  CONFIDENCE_LEVELS,
  EPISTEMIC_STATUSES,
  EVIDENCE_OBSERVATION_KINDS,
  EVIDENCE_REGION_KINDS,
  EVIDENCE_SOURCE_KINDS,
  EVIDENCE_STRENGTHS,
  EXPERIMENT_ACTION_CLASSES,
  EXPERIMENT_PROTOCOLS,
  EXPERIMENT_STATUSES,
  INVESTIGATION_ARTIFACT_KINDS,
  INVESTIGATION_ARTIFACT_STATUSES,
  INVESTIGATION_MISSIONS,
  INVESTIGATION_RECORD_TYPES,
  KNOWLEDGE_PROPOSAL_ACTIONS,
  REPORT_CANDIDATE_STATUSES,
  VERIFICATION_LEVELS,
  WORLD_STATE_KINDS,
  WORLD_STATE_VALIDITIES,
  type ArtifactSourceRef,
  type ChallengeRecord,
  type ClaimRecord,
  type ClaimSet,
  type EvidencePack,
  type WaivedCheckRecord,
  type EvidenceRecord,
  type ExperimentRecord,
  type InvestigationArtifactManifest,
  type InvestigationRecord,
  type InvestigationRecordType,
  type InvestigationReport,
  type KnowledgeProposal,
  type MissionCheckpoint,
  type WorldState,
} from '@shared/types/renderdocInvestigation';
import { KNOWLEDGE_CARD_TYPES, KNOWLEDGE_RELATION_KINDS } from '@shared/types/knowledge';
import { KnowledgeScopeSchema } from '@shared/types/knowledgeScopeSchema';
import { isCausalOrCounterfactualClaim } from './investigationInvariants';
import { VisualReportSchema } from './surface/visualReportSchema';
import type { VisualReportRecord } from '@shared/types/investigationVisualReport';

const nonEmpty = z.string().trim().min(1);
const hashValue = z.string().trim().min(16);
const optionalNonEmpty = nonEmpty.optional();

export const WorldStateSchema: ZodType<WorldState> = z
  .object({
    worldStateId: nonEmpty,
    kind: z.enum(WORLD_STATE_KINDS),
    captureRef: nonEmpty.refine(
      (value) => !/^[a-zA-Z]:[\\/]/.test(value) && !value.startsWith('/') && !value.startsWith('\\'),
      {
        message: 'captureRef must be session-owned, not an absolute path',
      },
    ),
    replay: z
      .object({
        adapter: nonEmpty,
        driver: nonEmpty,
        device: nonEmpty,
      })
      .strict(),
    shaderReplacement: z
      .object({
        shaderId: nonEmpty,
        replacementRef: nonEmpty,
      })
      .strict()
      .nullable(),
    patchStack: z.array(
      z
        .object({
          patchId: nonEmpty,
          summary: nonEmpty,
        })
        .strict(),
    ),
    focus: z
      .object({
        event: optionalNonEmpty,
        resource: optionalNonEmpty,
        pixel: z.object({ x: z.number(), y: z.number() }).strict().optional(),
        subresource: optionalNonEmpty,
      })
      .strict(),
    benchmark: z.union([
      z
        .object({
          warmup: z.number().nonnegative(),
          resolution: nonEmpty,
          // A replayed frame has no presentation, so its vsync may be stated as unverified rather than guessed.
          vsync: z.union([z.boolean(), z.object({ status: z.literal('unverified'), reason: nonEmpty }).strict()]),
          samplingProtocol: nonEmpty,
        })
        .strict(),
      z.object({ status: z.literal('not_measured'), reason: nonEmpty }).strict(),
    ]),
    validity: z.enum(WORLD_STATE_VALIDITIES),
  })
  .strict();

const EvidenceRecordShape = z
  .object({
    evidenceId: nonEmpty,
    mission: z.enum(INVESTIGATION_MISSIONS),
    observationKind: z.enum(EVIDENCE_OBSERVATION_KINDS),
    summary: nonEmpty,
    epistemicStatus: z.enum(EPISTEMIC_STATUSES),
    worldStateId: nonEmpty,
    source: z
      .object({
        kind: z.enum(EVIDENCE_SOURCE_KINDS),
        name: nonEmpty,
        parameterFingerprint: nonEmpty,
      })
      .strict(),
    artifactRefs: z.array(
      z
        .object({
          uri: nonEmpty,
          expectedHash: hashValue,
        })
        .strict(),
    ),
    taskRef: optionalNonEmpty,
    claimIds: z
      .array(nonEmpty)
      .default([])
      .describe(
        'Optional. Claims this evidence is about; a Claim also links its Evidence through its own evidenceIds, so omit this when the Claim does not exist yet.',
      ),
    experimentId: nonEmpty.nullable().optional(),
    region: z
      .object({
        kind: z.enum(EVIDENCE_REGION_KINDS),
        spec: nonEmpty,
      })
      .strict()
      .optional(),
    strength: z.enum(EVIDENCE_STRENGTHS),
    stale: z.boolean(),
  })
  .strict();

export const EvidenceRecordSchema: ZodType<EvidenceRecord> = EvidenceRecordShape;

export const EvidencePackSchema: ZodType<EvidencePack> = z
  .object({
    items: z.array(EvidenceRecordShape),
  })
  .strict();

const ClaimScopeSchema = z
  .object({
    capture: optionalNonEmpty,
    eventId: optionalNonEmpty,
    resourceId: optionalNonEmpty,
    pass: optionalNonEmpty,
    device: optionalNonEmpty,
    api: optionalNonEmpty,
    notes: optionalNonEmpty,
  })
  .strict()
  .refine((scope) => Object.values(scope).some((value) => typeof value === 'string' && value.length > 0), {
    message: 'Claim scope must include at least one axis',
  });

const CompactProvenanceSchema = z
  .object({
    sourceClaimId: nonEmpty,
    sourceEpistemicStatus: z.enum(EPISTEMIC_STATUSES),
    sourceVerificationLevel: z.enum(VERIFICATION_LEVELS),
  })
  .strict();

const projectionKindHelp =
  'Optional for an original Claim (omit or null); compact, report, and view denote projections of existing Claims.';
const compactProvenanceHelp =
  'Optional for an original Claim (omit or null); a projection requires a non-empty array of entries naming a source Claim by sourceClaimId. sourceEpistemicStatus and sourceVerificationLevel may be omitted: the program fills them from the source Claim, and a value you give must match it.';

const CITATION_MAX_LINES = 200;
const ClaimCitationSchema = z
  .object({
    uri: nonEmpty,
    textPointer: z.string().max(256).optional(),
    lineStart: z.number().int().min(1),
    lineEnd: z.number().int().min(1),
  })
  .strict()
  .refine(({ lineStart, lineEnd }) => lineEnd >= lineStart && lineEnd - lineStart < CITATION_MAX_LINES, {
    message: `lineEnd is lineStart or later, at most ${CITATION_MAX_LINES} lines in all`,
  });

const ClaimRecordShape = z
  .object({
    claimId: nonEmpty,
    claimKind: z.enum(CLAIM_KINDS),
    statement: nonEmpty,
    epistemic: z.enum(EPISTEMIC_STATUSES),
    confidence: z.enum(CONFIDENCE_LEVELS),
    verification: z.enum(VERIFICATION_LEVELS),
    worldStateId: nonEmpty,
    experimentId: nonEmpty.nullable(),
    declaresCounterfactual: z.boolean(),
    evidenceIds: z
      .array(nonEmpty)
      .optional()
      .describe(
        'EvidenceRecord.evidenceId values (or EvidencePack item IDs) this claim rests on. An observed claim that is not a projection must cite at least one.',
      ),
    citations: z
      .array(ClaimCitationSchema)
      .max(8)
      .optional()
      .describe(
        `Optional. The lines of long raw text (disassembly, IR, a patch, a large JSON result) this claim rests on; a reviewer receives them with the claim. uri is an artifactRefs URI of an Evidence in evidenceIds; textPointer and the inclusive lineStart and lineEnd are the ones artifact_read showed (a search match names its line), at most ${CITATION_MAX_LINES} lines each. The write result returns the first and last cited line to check.`,
      ),
    supports: z.array(nonEmpty).optional(),
    contradicts: z.array(nonEmpty).optional(),
    scope: ClaimScopeSchema,
    rootCause: z
      .object({
        trigger: nonEmpty,
        faultLocation: nonEmpty,
        failureMechanism: nonEmpty,
        propagation: nonEmpty,
        manifestation: nonEmpty,
        scope: nonEmpty,
        counterfactualEvidence: nonEmpty,
      })
      .strict()
      .optional(),
    decision: z
      .object({
        verdict: z.enum(CLAIM_DECISIONS),
        reason: nonEmpty,
        challengeId: optionalNonEmpty,
      })
      .strict()
      .optional(),
    projectionKind: z
      .enum(CLAIM_PROJECTION_KINDS, { error: projectionKindHelp })
      .nullable()
      .optional()
      .describe(projectionKindHelp),
    compactProvenance: z
      .array(CompactProvenanceSchema, { error: compactProvenanceHelp })
      .nullable()
      .optional()
      .describe(compactProvenanceHelp),
  })
  .strict()
  .superRefine((claim, ctx) => {
    if (isCausalOrCounterfactualClaim(claim) && !claim.experimentId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['experimentId'],
        message: 'causal_conclusion or counterfactual Claim requires experimentId',
      });
    }
    if (claim.projectionKind && (!claim.compactProvenance || claim.compactProvenance.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['compactProvenance'],
        message:
          'projected Claim requires non-empty compactProvenance; an original Claim may omit or use null for both',
      });
    }
  });

export const ClaimRecordSchema: ZodType<ClaimRecord> = ClaimRecordShape;

export const ClaimSetSchema: ZodType<ClaimSet> = z
  .object({
    items: z.array(ClaimRecordShape),
  })
  .strict();

export const ExperimentRecordSchema: ZodType<ExperimentRecord> = z
  .object({
    executionEvidence: z
      .object({
        baseline: z.object({ uri: nonEmpty, expectedHash: nonEmpty }).strict(),
        intervention: z.object({ uri: nonEmpty, expectedHash: nonEmpty }).strict(),
        variant: z.object({ uri: nonEmpty, expectedHash: nonEmpty }).strict(),
        rollback: z.object({ uri: nonEmpty, expectedHash: nonEmpty }).strict(),
        restored: z.object({ uri: nonEmpty, expectedHash: nonEmpty }).strict(),
      })
      .strict()
      .optional(),
    experimentId: nonEmpty,
    hypothesisClaimId: nonEmpty,
    intervention: z
      .object({
        type: nonEmpty,
        payload: z.record(z.string(), z.unknown()),
      })
      .strict(),
    baselineWorldStateId: nonEmpty,
    variantWorldStateId: optionalNonEmpty,
    restoredWorldStateId: optionalNonEmpty,
    controlledVariables: z.array(nonEmpty),
    changedVariables: z.array(nonEmpty),
    metrics: z.array(
      z
        .object({
          name: nonEmpty,
          kind: nonEmpty,
          unit: optionalNonEmpty,
        })
        .strict(),
    ),
    protocol: z
      .object({
        kind: z.enum(EXPERIMENT_PROTOCOLS),
        warmup: z.number().nonnegative(),
        noiseThreshold: z.number().nonnegative(),
      })
      .strict(),
    visualValidation: z
      .object({
        before: optionalNonEmpty,
        after: optionalNonEmpty,
        diff: optionalNonEmpty,
        region: optionalNonEmpty,
      })
      .strict()
      .optional(),
    result: z
      .object({
        summary: nonEmpty,
        accepted: z.boolean(),
      })
      .strict()
      .optional(),
    rollback: z
      .object({
        executed: z.boolean(),
        baselineRestored: z.boolean(),
        verifyEvidenceIds: z.array(nonEmpty),
      })
      .strict(),
    actionClass: z.enum(EXPERIMENT_ACTION_CLASSES).optional(),
    status: z.enum(EXPERIMENT_STATUSES),
  })
  .strict()
  .superRefine((experiment, ctx) => {
    if (experiment.status !== 'recorded' && experiment.status !== 'rolled_back') return;
    for (const field of ['result', 'variantWorldStateId', 'restoredWorldStateId'] as const) {
      if (experiment[field] === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `${field} is required when status is recorded or rolled_back`,
        });
      }
    }
  });

export const ChallengeRecordSchema: ZodType<ChallengeRecord> = z
  .object({
    challengeId: nonEmpty,
    targetRef: z
      .object({
        type: z.enum(CHALLENGE_TARGET_TYPES),
        id: nonEmpty,
      })
      .strict(),
    challengeKind: z.enum(CHALLENGE_KINDS),
    statement: nonEmpty,
    requiredFollowUp: optionalNonEmpty,
    impact: z.object({ overturns: optionalNonEmpty, nextStep: optionalNonEmpty }).strict().optional(),
    status: z.enum(CHALLENGE_STATUSES),
    resolutionClaimId: optionalNonEmpty,
    resolutionNote: optionalNonEmpty,
  })
  .strict()
  .superRefine((challenge, ctx) => {
    if (challenge.status === 'open' && !challenge.impact?.overturns && !challenge.impact?.nextStep) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['impact'],
        message:
          "open Challenge requires impact with at least one of: the result that would overturn or rewrite which conclusion (overturns), or how the user's next step changes (nextStep); a gap that changes neither is a review note, not a Challenge",
      });
    }
    if (challenge.status === 'resolved' && !challenge.resolutionClaimId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resolutionClaimId'],
        message: 'resolved Challenge requires resolutionClaimId',
      });
    }
    if (challenge.status === 'wont_fix' && !challenge.resolutionNote) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resolutionNote'],
        message: 'wont_fix Challenge requires resolutionNote: why the gap is left as it is',
      });
    }
  });

export const WaivedCheckRecordSchema: ZodType<WaivedCheckRecord> = z
  .object({
    check: nonEmpty,
    reason: nonEmpty,
    userMessageId: nonEmpty,
  })
  .strict();

export const MissionCheckpointSchema: ZodType<MissionCheckpoint> = z
  .object({
    checkpointId: nonEmpty,
    goal: nonEmpty,
    planVersion: nonEmpty.describe(
      'Stable approved plan version or artifact ID (for example plan-...); do not manually transcribe a content SHA-256 digest here. Verify the frozen plan URI and hash through its plan artifact.',
    ),
    established: z.array(nonEmpty).describe('Resolvable investigation ClaimRecord.claimId values; not artifact URIs.'),
    rejected: z.array(nonEmpty).describe('Resolvable investigation ClaimRecord.claimId values; not artifact URIs.'),
    completedExperiments: z.array(nonEmpty).describe('Resolvable investigation ExperimentRecord.experimentId values.'),
    waivedChecks: z
      .array(WaivedCheckRecordSchema)
      .optional()
      .describe('Checks explicitly waived by the user under userOverride; kept separate from verified checks.'),
    reasonForReplan: optionalNonEmpty,
    currentWorldStateId: nonEmpty.describe('Resolvable investigation WorldState.worldStateId.'),
    criticalArtifactRefs: z
      .array(nonEmpty)
      .describe(
        'Resolvable investigation manifest artifactId values (for example invart-...); not session:// URI strings. Raw content URI and hash pairs belong in EvidenceRecord.artifactRefs.',
      ),
    unresolvedFrontier: optionalNonEmpty,
  })
  .strict();

export const InvestigationReportSchema: ZodType<InvestigationReport> = z
  .object({
    title: nonEmpty,
    mission: z.enum(INVESTIGATION_MISSIONS),
    summary: nonEmpty,
    claimIds: z
      .array(nonEmpty)
      .describe(
        'Logical ClaimRecord.claimId values (including ClaimSet item IDs); a ready report requires at least one resolvable claimId.',
      ),
    evidenceIds: z
      .array(nonEmpty)
      .describe(
        'Logical EvidenceRecord.evidenceId values, including EvidencePack item IDs; not Investigation artifactId values.',
      ),
    experimentIds: z.array(nonEmpty),
    waivedChecks: z
      .array(WaivedCheckRecordSchema)
      .optional()
      .describe(
        'Checks explicitly waived by the user under userOverride; kept separate from verified verification coverage.',
      ),
    reportContract: z
      .object({
        conclusion: nonEmpty,
        evidence: nonEmpty,
        verification: nonEmpty,
        limitations: nonEmpty,
        status: nonEmpty.describe(
          'For Mission completed, use exactly verified, conclusive or complete (case-insensitive). Other text cannot satisfy the completion gate.',
        ),
        links: nonEmpty,
        artifactIds: z.array(nonEmpty).min(1),
        candidateStatus: z.enum(REPORT_CANDIDATE_STATUSES),
      })
      .strict()
      .optional(),
  })
  .strict();

const KnowledgeProposalItemSchema = z
  .object({
    action: z.enum(KNOWLEDGE_PROPOSAL_ACTIONS),
    type: z.enum(KNOWLEDGE_CARD_TYPES),
    title: nonEmpty,
    body: nonEmpty,
    rationale: nonEmpty,
    scope: KnowledgeScopeSchema,
    verification: z.object({ level: z.enum(VERIFICATION_LEVELS), note: nonEmpty }).strict(),
    sourceRefs: z
      .array(z.object({ uri: nonEmpty, expectedHash: hashValue }).strict())
      .min(1)
      .describe('session:// URIs of the records and tool results the item rests on, with the hash that was read.'),
    relatedCards: z
      .array(
        z
          .object({
            cardId: nonEmpty,
            contentHash: z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/i),
            relation: z.enum(KNOWLEDGE_RELATION_KINDS),
          })
          .strict(),
      )
      .describe('Existing cards at the version compared; every action other than add names at least one.'),
    negative: z
      .object({ when: nonEmpty, whatFailed: nonEmpty, why: nonEmpty, evidence: nonEmpty, doNotRetryUnless: nonEmpty })
      .strict()
      .optional(),
  })
  .strict()
  .refine((item) => item.action === 'add' || item.relatedCards.length > 0, {
    message: 'an action other than add names the existing cards it changes in relatedCards',
    path: ['relatedCards'],
  });

export const KnowledgeProposalSchema: ZodType<KnowledgeProposal> = z
  .object({ items: z.array(KnowledgeProposalItemSchema).min(1).max(8) })
  .strict();

export const ArtifactSourceRefSchema: ZodType<ArtifactSourceRef> = z
  .object({
    artifactId: nonEmpty,
    expectedHash: hashValue,
  })
  .strict();

export const InvestigationIndexEntrySchema = z
  .object({
    artifactId: nonEmpty,
    kind: z.enum(INVESTIGATION_ARTIFACT_KINDS),
    recordType: nonEmpty,
    status: z.enum(INVESTIGATION_ARTIFACT_STATUSES),
    contentUri: nonEmpty,
    manifestUri: nonEmpty,
    contentHash: hashValue,
    createdAt: nonEmpty,
    supersedes: optionalNonEmpty,
    recordKey: z.string(),
  })
  .strict();

export const InvestigationIndexDocumentSchema = z
  .object({
    artifacts: z.array(InvestigationIndexEntrySchema),
  })
  .strict();

export const InvestigationArtifactManifestSchema: ZodType<InvestigationArtifactManifest> = z
  .object({
    artifactId: nonEmpty,
    mission: z.enum(INVESTIGATION_MISSIONS),
    kind: z.enum(INVESTIGATION_ARTIFACT_KINDS),
    status: z.enum(INVESTIGATION_ARTIFACT_STATUSES),
    title: nonEmpty,
    summary: nonEmpty,
    contentRef: nonEmpty,
    sourceRefs: z.array(ArtifactSourceRefSchema),
    contentHash: hashValue,
    recordType: z.enum(INVESTIGATION_RECORD_TYPES),
    worldStateId: optionalNonEmpty,
    supersedes: optionalNonEmpty,
    createdAt: nonEmpty,
  })
  .strict();

export interface InvestigationRecordByType {
  WorldState: WorldState;
  EvidenceRecord: EvidenceRecord;
  EvidencePack: EvidencePack;
  ClaimRecord: ClaimRecord;
  ClaimSet: ClaimSet;
  ExperimentRecord: ExperimentRecord;
  ChallengeRecord: ChallengeRecord;
  MissionCheckpoint: MissionCheckpoint;
  InvestigationReport: InvestigationReport;
  VisualReport: VisualReportRecord;
  KnowledgeProposal: KnowledgeProposal;
}

const RECORD_SCHEMAS: { [Type in InvestigationRecordType]: ZodType<InvestigationRecordByType[Type]> } = {
  WorldState: WorldStateSchema,
  EvidenceRecord: EvidenceRecordSchema,
  EvidencePack: EvidencePackSchema,
  ClaimRecord: ClaimRecordSchema,
  ClaimSet: ClaimSetSchema,
  ExperimentRecord: ExperimentRecordSchema,
  ChallengeRecord: ChallengeRecordSchema,
  MissionCheckpoint: MissionCheckpointSchema,
  InvestigationReport: InvestigationReportSchema,
  VisualReport: VisualReportSchema,
  KnowledgeProposal: KnowledgeProposalSchema,
};

/** The schema exposed to callers for one investigation record type. */
export function getInvestigationRecordJsonSchema(recordType: string): Record<string, unknown> {
  return z.toJSONSchema(RECORD_SCHEMAS[requireRecordType(recordType)], {
    target: 'draft-2020-12',
    io: 'input',
  }) as Record<string, unknown>;
}

function requireRecordType(recordType: string): InvestigationRecordType {
  const known = INVESTIGATION_RECORD_TYPES.find((candidate) => candidate === recordType);
  if (!known) throw new Error(`unknown recordType ${recordType}`);
  return known;
}

export function parseInvestigationRecord(recordType: string, value: unknown): InvestigationRecord {
  return RECORD_SCHEMAS[requireRecordType(recordType)].parse(value);
}

/** A record of one known type; callers that need the specific shape name the type they expect. */
export function parseInvestigationRecordOf<Type extends InvestigationRecordType>(
  recordType: Type,
  value: unknown,
): InvestigationRecordByType[Type] {
  return RECORD_SCHEMAS[recordType].parse(value);
}

const OPAQUE_KEYS = new Set(['opaqueProviderPayload', 'rawProviderOutput', 'providerOpaque', 'opaquePayload']);

export function assertNoOpaqueProviderPayload(value: unknown, path = 'record'): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoOpaqueProviderPayload(item, `${path}[${index}]`));
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (OPAQUE_KEYS.has(key)) {
      throw new Error(`${path}.${key}`);
    }
    assertNoOpaqueProviderPayload(child, `${path}.${key}`);
  }
}
