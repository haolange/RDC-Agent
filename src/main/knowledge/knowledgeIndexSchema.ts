import { z } from 'zod';
import { KNOWLEDGE_CARD_TYPES, KNOWLEDGE_LIFECYCLES } from '@shared/types/knowledge';
import { KnowledgeRelationSchema, KnowledgeScopeSchema } from '@shared/types/knowledgeScopeSchema';

export const KnowledgeIndexEntrySchema = z
  .object({
    cardId: z.string().trim().min(1),
    spaceId: z.string().trim().min(1),
    relativePath: z.string().trim().min(1),
    title: z.string(),
    type: z.enum(KNOWLEDGE_CARD_TYPES).optional(),
    lifecycle: z.enum(KNOWLEDGE_LIFECYCLES).optional(),
    scope: KnowledgeScopeSchema,
    relations: z.array(KnowledgeRelationSchema),
    headings: z.array(z.string()),
    lexical: z.string(),
    updatedAt: z.number().int(),
    contentHash: z.string().min(1),
    sourceStatus: z.string().optional(),
    caseId: z.string().optional(),
    shaderFingerprints: z.array(z.string()).optional(),
    passNames: z.array(z.string()).optional(),
    preview: z.string().optional(),
  })
  .strict();

export const KnowledgeIndexSnapshotSchema = z
  .object({
    revision: z.string().min(1),
    builtAt: z.string().min(1),
    cards: z.array(KnowledgeIndexEntrySchema),
  })
  .strict();
