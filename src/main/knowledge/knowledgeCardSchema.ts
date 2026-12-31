import { z } from 'zod';
import { parse as parseYaml } from 'yaml';
import {
  KNOWLEDGE_CAPTURE_KEY_LIMIT,
  KNOWLEDGE_CARD_TYPES,
  KNOWLEDGE_CASE_CHAPTERS,
  KNOWLEDGE_IMAGE_ROLES,
  KNOWLEDGE_LIFECYCLES,
  type KnowledgeCardRecord,
  type KnowledgeCaseChapters,
  type KnowledgeImageRef,
  type KnowledgeRelation,
  type KnowledgeScope,
} from '@shared/types/knowledge';
import { KnowledgeRelationSchema, KnowledgeScopeSchema } from '@shared/types/knowledgeScopeSchema';
import { sanitizeKnowledgeImages } from './knowledgeImages';

const optionalString = z.string().trim().min(1).optional();

export const KnowledgeImageRefSchema = z
  .object({
    relativePath: z.string().trim().min(1),
    role: z.enum(KNOWLEDGE_IMAGE_ROLES),
    alt: optionalString,
  })
  .strict();

export const KnowledgeCaseChaptersSchema = z
  .object({
    claim: optionalString,
    scopeExclusions: optionalString,
    symptoms: optionalString,
    evidence: optionalString,
    rootCause: optionalString,
    experimentVerification: optionalString,
    fix: optionalString,
    negative: optionalString,
    openChallenges: optionalString,
    derived: optionalString,
  })
  .strict();

type CaptureKey = 'shaderFingerprints' | 'passNames';
const captureKeyList = z.array(z.string().min(1).max(256)).max(KNOWLEDGE_CAPTURE_KEY_LIMIT);

/** Hand-written frontmatter and packages may hold anything; only the usable strings become keys. */
export function captureKeysIn(source: Record<string, unknown>): Pick<KnowledgeCardRecord, CaptureKey> {
  const keys: Pick<KnowledgeCardRecord, CaptureKey> = {};
  for (const name of ['shaderFingerprints', 'passNames'] as const) {
    const value = source[name];
    const values = (Array.isArray(value) ? value : [])
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim().slice(0, 256))
      .slice(0, KNOWLEDGE_CAPTURE_KEY_LIMIT);
    if (values.length) keys[name] = values;
  }
  return keys;
}

export const KnowledgeCardRecordSchema = z
  .object({
    cardId: z.string().trim().min(1),
    spaceId: z.string().trim().min(1),
    relativePath: z.string().trim().min(1),
    type: z.enum(KNOWLEDGE_CARD_TYPES),
    lifecycle: z.enum(KNOWLEDGE_LIFECYCLES),
    title: z.string().trim().min(1),
    scope: KnowledgeScopeSchema.default({}),
    relations: z.array(KnowledgeRelationSchema).default([]),
    body: z.string(),
    preview: optionalString,
    updatedAt: z.number().int().nonnegative().optional(),
    sourceStatus: optionalString,
    caseId: optionalString,
    shaderFingerprints: captureKeyList.optional(),
    passNames: captureKeyList.optional(),
    chapters: KnowledgeCaseChaptersSchema.optional(),
    images: z.array(KnowledgeImageRefSchema).default([]),
    missingAssets: z.array(z.string().trim().min(1)).optional(),
    sourceHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    sourceMtimeMs: z.number().int().nonnegative().optional(),
    sourceSize: z.number().int().nonnegative().optional(),
  })
  .strict();

export function splitFrontmatter(source: string): { rawMeta: string | null; body: string } {
  const normalized = source.replace(/^\uFEFF/, '');
  const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { rawMeta: null, body: normalized.trim() };
  return { rawMeta: match[1], body: match[2].trim() };
}

export function parseLooseMeta(rawMeta: string): Record<string, unknown> {
  try {
    const parsed = parseYaml(rawMeta);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through to line parser
  }
  const meta: Record<string, unknown> = {};
  for (const line of rawMeta.split(/\r?\n/)) {
    const separator = line.indexOf(':');
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    const raw = line.slice(separator + 1).trim();
    try {
      meta[key] = JSON.parse(raw);
    } catch {
      meta[key] = raw;
    }
  }
  return meta;
}

export interface ParsedKnowledgeSource {
  meta: Record<string, unknown>;
  body: string;
  record: Pick<KnowledgeCardRecord, 'cardId' | 'title' | 'body' | 'preview'> & Partial<KnowledgeCardRecord>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function extractTitle(meta: Record<string, unknown>, body: string, fallback: string): string {
  const titled = readString(meta.title);
  if (titled) return titled;
  const heading = body.match(/^#\s+(.+)$/m);
  return heading?.[1]?.trim() || fallback;
}

function parseScope(raw: unknown): KnowledgeScope {
  const parsed = KnowledgeScopeSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : {};
}

function parseRelations(raw: unknown): KnowledgeRelation[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const parsed = KnowledgeRelationSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

function parseChapters(raw: unknown, body: string): KnowledgeCaseChapters | undefined {
  const fromMeta = KnowledgeCaseChaptersSchema.safeParse(raw ?? {});
  const chapters: KnowledgeCaseChapters = fromMeta.success ? { ...fromMeta.data } : {};
  const headingMap: Record<string, keyof KnowledgeCaseChapters> = {
    claim: 'claim',
    'scope + exclusions': 'scopeExclusions',
    'scope+exclusions': 'scopeExclusions',
    scope: 'scopeExclusions',
    symptoms: 'symptoms',
    evidence: 'evidence',
    rootcause: 'rootCause',
    'root cause': 'rootCause',
    experiment: 'experimentVerification',
    verification: 'experimentVerification',
    'experiment + verification': 'experimentVerification',
    fix: 'fix',
    negative: 'negative',
    openchallenges: 'openChallenges',
    'open challenges': 'openChallenges',
    derived: 'derived',
  };
  const sections = body.split(/^##\s+/m).slice(1);
  for (const section of sections) {
    const newline = section.indexOf('\n');
    const title = (newline < 0 ? section : section.slice(0, newline)).trim().toLowerCase();
    const content = (newline < 0 ? '' : section.slice(newline + 1)).trim();
    const key = headingMap[title];
    if (key && content && !chapters[key]) chapters[key] = content;
  }
  return Object.keys(chapters).length > 0 ? chapters : undefined;
}

export function missingCaseChapters(chapters: KnowledgeCaseChapters | undefined): string[] {
  return KNOWLEDGE_CASE_CHAPTERS.filter((chapter) => !chapters?.[chapter]?.trim());
}

export function parseKnowledgeFrontmatter(
  source: string,
  options: {
    spaceId?: string;
    relativePath?: string;
    fallbackTitle?: string;
  } = {},
): ParsedKnowledgeSource {
  const { rawMeta, body } = splitFrontmatter(source);
  const meta = rawMeta ? parseLooseMeta(rawMeta) : {};
  const relativePath = options.relativePath?.replace(/^\/+/, '') || 'untitled.md';
  const spaceId = options.spaceId || 'user';
  const title = extractTitle(meta, body, options.fallbackTitle || relativePath.replace(/\.md$/i, ''));
  const typeParsed = z.enum(KNOWLEDGE_CARD_TYPES).safeParse(meta.type);
  const lifecycleParsed = z.enum(KNOWLEDGE_LIFECYCLES).safeParse(meta.lifecycle);
  const record: ParsedKnowledgeSource['record'] = {
    cardId: readString(meta.cardId) || `${spaceId}:${relativePath}`,
    spaceId,
    relativePath,
    title,
    body,
    scope: parseScope(meta.scope),
    relations: parseRelations(meta.relations),
    sourceStatus: readString(meta.sourceStatus) || readString(asRecord(meta.meta).status),
    caseId: readString(meta.caseId) || readString(meta.case_id),
  };
  const sourceHash = readString(meta.sourceHash);
  if (sourceHash && /^[a-f0-9]{64}$/.test(sourceHash)) record.sourceHash = sourceHash;
  const sourceMtimeMs = Number(meta.sourceMtimeMs);
  if (Number.isInteger(sourceMtimeMs) && sourceMtimeMs >= 0) record.sourceMtimeMs = sourceMtimeMs;
  const sourceSize = Number(meta.sourceSize);
  if (Number.isInteger(sourceSize) && sourceSize >= 0) record.sourceSize = sourceSize;
  if (typeParsed.success) record.type = typeParsed.data;
  if (lifecycleParsed.success) record.lifecycle = lifecycleParsed.data;
  Object.assign(record, captureKeysIn(meta));
  if (record.type === 'case') record.chapters = parseChapters(meta.chapters, body);
  const images = sanitizeKnowledgeImages(
    Array.isArray(meta.images) ? (meta.images as KnowledgeImageRef[]) : undefined,
    relativePath,
    record.caseId,
  );
  if (images.length > 0) record.images = images;
  if (Array.isArray(meta.missingAssets)) {
    const missing = meta.missingAssets.filter(
      (value): value is string => typeof value === 'string' && value.trim().length > 0,
    );
    if (missing.length > 0) record.missingAssets = missing;
  }
  return { meta, body, record };
}

export function serializeKnowledgeCard(record: KnowledgeCardRecord): string {
  const yamlLines = [
    `cardId: ${JSON.stringify(record.cardId)}`,
    `type: ${JSON.stringify(record.type)}`,
    `lifecycle: ${JSON.stringify(record.lifecycle)}`,
    `title: ${JSON.stringify(record.title)}`,
    `scope: ${JSON.stringify(record.scope)}`,
    `relations: ${JSON.stringify(record.relations)}`,
  ];
  if (record.sourceStatus) yamlLines.push(`sourceStatus: ${JSON.stringify(record.sourceStatus)}`);
  if (record.caseId) yamlLines.push(`caseId: ${JSON.stringify(record.caseId)}`);
  if (record.preview && record.preview !== record.title) yamlLines.push(`preview: ${JSON.stringify(record.preview)}`);
  if (record.sourceHash) yamlLines.push(`sourceHash: ${JSON.stringify(record.sourceHash)}`);
  if (record.sourceMtimeMs != null) yamlLines.push(`sourceMtimeMs: ${record.sourceMtimeMs}`);
  if (record.sourceSize != null) yamlLines.push(`sourceSize: ${record.sourceSize}`);
  if (record.shaderFingerprints?.length)
    yamlLines.push(`shaderFingerprints: ${JSON.stringify(record.shaderFingerprints)}`);
  if (record.passNames?.length) yamlLines.push(`passNames: ${JSON.stringify(record.passNames)}`);
  if (record.chapters) yamlLines.push(`chapters: ${JSON.stringify(record.chapters)}`);
  if (record.images?.length) yamlLines.push(`images: ${JSON.stringify(record.images)}`);
  if (record.missingAssets?.length) yamlLines.push(`missingAssets: ${JSON.stringify(record.missingAssets)}`);
  return `---\n${yamlLines.join('\n')}\n---\n\n${record.body.trim()}\n`;
}

/** `sourceStatus=fixed` is historical provenance, never verification. */
export function sourceStatusImpliesVerified(sourceStatus: string | undefined): boolean {
  return sourceStatus != null && sourceStatus !== 'fixed' && sourceStatus === 'verified';
}
