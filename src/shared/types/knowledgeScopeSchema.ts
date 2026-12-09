import { z } from 'zod';
import { KNOWLEDGE_RELATION_KINDS, KNOWLEDGE_SCOPE_AXES } from './knowledge';

const optionalString = z.string().trim().min(1).optional();

/** Where a Knowledge card applies: the card's own scope, a Candidate's and a distilled proposal's. */
export const KnowledgeScopeSchema = z
  .object({
    project: optionalString,
    engine: optionalString,
    engineVersion: optionalString,
    api: optionalString,
    platform: optionalString,
    gpuVendor: optionalString,
    gpuArch: optionalString,
    device: optionalString,
    driver: optionalString,
    capture: optionalString,
    pipelineStage: optionalString,
    pass: optionalString,
    shaderFamily: optionalString,
    materialFamily: optionalString,
    quality: optionalString,
    resolution: optionalString,
    featureConfiguration: optionalString,
    exclusions: z.partialRecord(z.enum(KNOWLEDGE_SCOPE_AXES), z.array(z.string().trim().min(1))).optional(),
  })
  .strict();

export const KnowledgeRelationSchema = z
  .object({
    kind: z.enum(KNOWLEDGE_RELATION_KINDS),
    targetCardId: z.string().trim().min(1),
  })
  .strict();
