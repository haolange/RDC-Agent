import path from 'path';
import YAML from 'yaml';
import { diagnoseManifestToolTokens } from '@shared/constants/agentToolTokens';
import { isAgentIconPreset } from '@shared/constants/agents';
import { AGENT_ACCESS_CEILINGS, AGENT_COMPLETION_CONTRACTS } from '@shared/types/agentManifest';
import { INVESTIGATION_ARTIFACT_KINDS, type InvestigationArtifactKind } from '@shared/types/renderdocInvestigation';
import { COMPOSE_ACCENT_FALLBACK, normalizeAgentAccent } from '@shared/theme/composeAccent';
import {
  agentTextTranslationsSchema,
  handoffLabelTranslationsSchema,
  handoffPromptTranslationsSchema,
} from '@shared/utils/handoffLabels';
import { rejectGpuOperationReferences } from '../../runtime/gpuOperationReferences';
import type {
  AgentHandoffDefinition,
  AgentManifestDefinition,
  AgentManifestDraft,
  AgentAccessCeiling,
  AgentCompletionContract,
  HandoffSurface,
} from '@shared/types/agentManifest';

/** The frontmatter fields a manifest may declare; any other field invalidates the file. */
const FRONTMATTER_FIELDS = new Set([
  'name',
  'description',
  'argument-hint',
  'description-translations',
  'argument-hint-translations',
  'target',
  'based-on',
  'icon',
  'accent',
  'enabled',
  'user-invocable',
  'disable-model-invocation',
  'access-ceiling',
  'completion-contract',
  'investigation-writes',
  'max-turns',
  'tools',
  'skills',
  'mcp-servers',
  'agents',
  'handoffs',
  'metadata',
]);

/** The fields a handoff may declare; any other field invalidates the file. */
const HANDOFF_FIELDS = new Set([
  'label',
  'labelTranslations',
  'agent',
  'prompt',
  'promptTranslations',
  'send',
  'surface',
  'requiredSkillIds',
  'requiredToolIds',
]);

const unknownFields = (record: Record<string, unknown>, known: ReadonlySet<string>): string[] =>
  Object.keys(record).filter((key) => !known.has(key));

export interface ManifestParseOk {
  ok: true;
  definition: AgentManifestDefinition;
}

export interface ManifestParseInvalid {
  ok: false;
  reason: string;
}

export type ManifestParseResult = ManifestParseOk | ManifestParseInvalid;

const readStringArray = (value: unknown): string[] | null => {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    if (value.some((entry) => typeof entry !== 'string')) return null;
    return value.map((entry) => entry.trim()).filter(Boolean);
  }
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return null;
};

const isInvestigationKind = (value: string): value is InvestigationArtifactKind =>
  (INVESTIGATION_ARTIFACT_KINDS as readonly string[]).includes(value);

/** A declared kind outside the closed registry invalidates the file rather than silently granting nothing. */
const readInvestigationWrites = (value: unknown): InvestigationArtifactKind[] | undefined | string => {
  if (value === undefined) return undefined;
  const kinds = readStringArray(value);
  const unknown = kinds?.filter((kind) => !isInvestigationKind(kind)) ?? [];
  if (!kinds || unknown.length > 0) {
    return `investigation-writes must list investigation kinds (${INVESTIGATION_ARTIFACT_KINDS.join(', ')})${unknown.length > 0 ? `; unknown: ${unknown.join(', ')}` : ''}.`;
  }
  return [...new Set(kinds.filter(isInvestigationKind))];
};

type ManifestTranslations = Pick<AgentManifestDefinition, 'descriptionTranslations' | 'argumentHintTranslations'>;

const readTranslations = (record: Record<string, unknown>): ManifestTranslations | string => {
  const translations: ManifestTranslations = {};
  for (const [key, field] of [
    ['description-translations', 'descriptionTranslations'],
    ['argument-hint-translations', 'argumentHintTranslations'],
  ] as const) {
    if (record[key] === undefined) continue;
    const parsed = agentTextTranslationsSchema.safeParse(record[key]);
    if (!parsed.success) return `${key}: ${parsed.error.message}`;
    translations[field] = parsed.data;
  }
  return translations;
};

const readBoolean = (value: unknown, fallback: boolean): boolean | null => {
  if (value === undefined) return fallback;
  return typeof value === 'boolean' ? value : null;
};

const readHandoffsStrict = (value: unknown): AgentHandoffDefinition[] | string => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return 'handoffs must be an array when present.';
  const handoffs: AgentHandoffDefinition[] = [];
  for (const [index, entry] of value.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return `handoffs[${index}] must be an object.`;
    }
    const candidate = entry as Record<string, unknown>;
    const unknown = unknownFields(candidate, HANDOFF_FIELDS);
    if (unknown.length > 0) return `handoffs[${index}] declares unknown field(s): ${unknown.join(', ')}.`;
    const label = typeof candidate.label === 'string' ? candidate.label.trim() : '';
    const agent = typeof candidate.agent === 'string' ? candidate.agent.trim() : '';
    const prompt = typeof candidate.prompt === 'string' ? candidate.prompt.trim() : '';
    if (!label || !agent || !prompt) {
      return `handoffs[${index}] requires non-empty label, agent, and prompt.`;
    }
    if (candidate.send !== undefined && typeof candidate.send !== 'boolean') {
      return `handoffs[${index}].send must be a boolean.`;
    }
    if (candidate.surface !== undefined && !HANDOFF_SURFACES.includes(candidate.surface as HandoffSurface)) {
      return `handoffs[${index}].surface must be turn-end, plan-gate, or hidden.`;
    }
    const requiredSkillIds = readStringArray(candidate.requiredSkillIds);
    if (requiredSkillIds === null) {
      return `handoffs[${index}].requiredSkillIds must be a string array when present.`;
    }
    const requiredToolIds = readStringArray(candidate.requiredToolIds);
    if (requiredToolIds === null) {
      return `handoffs[${index}].requiredToolIds must be a string array when present.`;
    }
    const handoff: AgentHandoffDefinition = { label, agent, prompt };
    if (candidate.labelTranslations !== undefined) {
      const translated = handoffLabelTranslationsSchema.safeParse(candidate.labelTranslations);
      if (!translated.success) return `handoffs[${index}].labelTranslations: ${translated.error.message}`;
      handoff.labelTranslations = translated.data;
    }
    if (candidate.promptTranslations !== undefined) {
      const translated = handoffPromptTranslationsSchema.safeParse(candidate.promptTranslations);
      if (!translated.success) return `handoffs[${index}].promptTranslations: ${translated.error.message}`;
      handoff.promptTranslations = translated.data;
    }
    if (typeof candidate.send === 'boolean') handoff.send = candidate.send;
    if (typeof candidate.surface === 'string') handoff.surface = candidate.surface as HandoffSurface;
    if (requiredSkillIds.length > 0) handoff.requiredSkillIds = requiredSkillIds;
    if (requiredToolIds.length > 0) handoff.requiredToolIds = requiredToolIds;
    handoffs.push(handoff);
  }
  return handoffs;
};

export function parseAgentMarkdownStrict(
  rawContent: string,
  filePath: string,
  fallbackId: string,
  updatedAt: string,
  builtin: boolean,
): ManifestParseResult {
  try {
    const raw = rawContent.replace(/^\uFEFF/u, '');
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(raw);
    if (!match) {
      return { ok: false, reason: 'Manifest must use YAML frontmatter delimited by ---.' };
    }
    const frontmatter = YAML.parse(match[1]) as unknown;
    if (!frontmatter || typeof frontmatter !== 'object' || Array.isArray(frontmatter)) {
      return { ok: false, reason: 'Manifest frontmatter must be a YAML object.' };
    }
    rejectGpuOperationReferences('agent', filePath, frontmatter);
    const record = frontmatter as Record<string, unknown>;
    const unknown = unknownFields(record, FRONTMATTER_FIELDS);
    if (unknown.length > 0) {
      return { ok: false, reason: `Manifest frontmatter declares unknown field(s): ${unknown.join(', ')}.` };
    }
    const name = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : fallbackId;
    const tools = readStringArray(record.tools);
    const skills = readStringArray(record.skills);
    const mcpServers = readStringArray(record['mcp-servers']);
    const agents = readStringArray(record.agents);
    if (
      record['based-on'] !== undefined &&
      (typeof record['based-on'] !== 'string' || !/^[0-9a-f]{64}$/u.test(record['based-on']))
    ) {
      return { ok: false, reason: 'based-on must be the 64-hex sourceHash of the builtin profile it was copied from.' };
    }
    const enabled = readBoolean(record.enabled, true);
    const userInvocable = readBoolean(record['user-invocable'], true);
    const disableModelInvocation = readBoolean(record['disable-model-invocation'], false);
    if (!tools || !skills || !mcpServers || !agents) {
      return { ok: false, reason: 'tools/skills/mcp-servers/agents must be string arrays when present.' };
    }
    if (enabled === null || userInvocable === null || disableModelInvocation === null) {
      return { ok: false, reason: 'enabled/user-invocable/disable-model-invocation must be booleans when present.' };
    }
    const handoffs = readHandoffsStrict(record.handoffs);
    if (typeof handoffs === 'string') {
      return { ok: false, reason: handoffs };
    }
    const tokenDiagnostics = diagnoseManifestToolTokens(tools);
    if (tokenDiagnostics.length > 0) {
      return {
        ok: false,
        reason: tokenDiagnostics.map((entry) => `${entry.token}: ${entry.message}`).join('; '),
      };
    }
    if (record['max-turns'] !== undefined && (typeof record['max-turns'] !== 'number' || record['max-turns'] <= 0)) {
      return { ok: false, reason: 'max-turns must be a positive number when present.' };
    }
    if (
      record['access-ceiling'] !== undefined &&
      !AGENT_ACCESS_CEILINGS.includes(record['access-ceiling'] as AgentAccessCeiling)
    ) {
      return { ok: false, reason: 'access-ceiling must be read-only, workspace-write, or full.' };
    }
    if (
      record['completion-contract'] !== undefined &&
      !AGENT_COMPLETION_CONTRACTS.includes(record['completion-contract'] as AgentCompletionContract)
    ) {
      return { ok: false, reason: 'completion-contract must be final-answer or investigation-report.' };
    }
    const investigationWrites = readInvestigationWrites(record['investigation-writes']);
    if (typeof investigationWrites === 'string') return { ok: false, reason: investigationWrites };
    const translations = readTranslations(record);
    if (typeof translations === 'string') return { ok: false, reason: translations };
    return {
      ok: true,
      definition: {
        id: fallbackId,
        fileName: path.basename(filePath),
        filePath,
        name,
        description: typeof record.description === 'string' ? record.description.trim() : '',
        argumentHint: typeof record['argument-hint'] === 'string' ? record['argument-hint'].trim() : '',
        ...translations,
        target: typeof record.target === 'string' && record.target.trim() ? record.target.trim() : 'gpu-agent',
        ...(typeof record['based-on'] === 'string' ? { basedOn: record['based-on'] } : {}),
        icon: isAgentIconPreset(record.icon) ? record.icon : 'message-orbit',
        accent: normalizeAgentAccent(record.accent, COMPOSE_ACCENT_FALLBACK),
        disableModelInvocation,
        userInvocable,
        ...(typeof record['access-ceiling'] === 'string'
          ? { accessCeiling: record['access-ceiling'] as AgentAccessCeiling }
          : {}),
        ...(typeof record['completion-contract'] === 'string'
          ? { completionContract: record['completion-contract'] as AgentCompletionContract }
          : {}),
        ...(investigationWrites ? { investigationWrites } : {}),
        tools,
        skills,
        mcpServers,
        agents,
        handoffs,
        metadata:
          record.metadata && typeof record.metadata === 'object' && !Array.isArray(record.metadata)
            ? (record.metadata as Record<string, unknown>)
            : {},
        instructions: match[2].trim(),
        builtin,
        enabled,
        maxTurns: typeof record['max-turns'] === 'number' && record['max-turns'] > 0 ? record['max-turns'] : undefined,
        updatedAt,
      },
    };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export function serializeAgentMarkdown(definition: AgentManifestDraft): string {
  const frontmatter: Record<string, unknown> = {
    name: definition.name,
    description: definition.description,
    'argument-hint': definition.argumentHint,
    target: definition.target || 'gpu-agent',
    ...(definition.basedOn ? { 'based-on': definition.basedOn } : {}),
    icon: isAgentIconPreset(definition.icon) ? definition.icon : 'message-orbit',
    accent: normalizeAgentAccent(definition.accent, COMPOSE_ACCENT_FALLBACK),
    'disable-model-invocation': definition.disableModelInvocation,
    'user-invocable': definition.userInvocable,
    enabled: definition.enabled,
    ...(definition.accessCeiling ? { 'access-ceiling': definition.accessCeiling } : {}),
    ...(definition.completionContract ? { 'completion-contract': definition.completionContract } : {}),
    ...(definition.investigationWrites ? { 'investigation-writes': definition.investigationWrites } : {}),
    ...(definition.maxTurns ? { 'max-turns': definition.maxTurns } : {}),
    tools: definition.tools,
    skills: definition.skills,
    'mcp-servers': definition.mcpServers,
    agents: definition.agents,
    handoffs: definition.handoffs,
    metadata: definition.metadata,
  };
  return `---\n${YAML.stringify(frontmatter).trim()}\n---\n\n${definition.instructions.trim()}\n`;
}

export const HANDOFF_SURFACES = ['turn-end', 'plan-gate', 'hidden'] as const satisfies readonly HandoffSurface[];
