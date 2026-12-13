/**
 * Canonical builtin Skill inventory for T12.
 * 26 Mission / Knowledge / Coordinator + 10 general. No orphan, duplicate, or legacy names.
 */

export const GENERAL_SKILL_IDS = [
  'debug',
  'verify',
  'simplify',
  'remember',
  'surface-composition',
  'rdc-context',
  'rdc-tool-shell',
  'debugger-rdc-tools',
  'analyzer-rdc-tools',
  'optimizer-rdc-tools',
] as const;

export const MISSION_KNOWLEDGE_COORDINATOR_SKILL_IDS = [
  'execution-orchestrator',
  'debugger-coordinator',
  'analyzer-coordinator',
  'optimizer-coordinator',
  'investigation-planning',
  'investigation-roles',
  'debugger-causal-method',
  'analyzer-architecture-method',
  'optimization-experiment',
  'skeptic-review',
  'report-composition',
  'renderdoc-execution',
  'renderdoc-investigation',
  'capture-preflight',
  'capture-facts',
  'artifact-provenance',
  'pass-graph-analysis',
  'shader-ir-analysis',
  'pixel-forensics',
  'resource-versioning',
  'cross-capture-alignment',
  'knowledge-retrieval',
  'knowledge-research',
  'knowledge-distillation',
  'knowledge-candidate',
  'renderdoc-glossary',
] as const;

export const CANONICAL_SKILL_IDS = [...MISSION_KNOWLEDGE_COORDINATOR_SKILL_IDS, ...GENERAL_SKILL_IDS] as const;

export type CanonicalSkillId = (typeof CANONICAL_SKILL_IDS)[number];
export type SkillCallEntry = 'agent.md-skills' | 'task-matched-or-explicit';
export type CanonicalSkillLane = 'general' | 'mission-knowledge-coordinator';

/** Operation knowledge: shared CLI rules plus one manual for each Mission. Never an execution grant. */
export const RDC_OPERATION_MANUAL_SKILL_IDS = [
  'rdc-tool-shell',
  'debugger-rdc-tools',
  'analyzer-rdc-tools',
  'optimizer-rdc-tools',
] as const;

export const SKILL_ARMED_BY_PROFILE: Record<string, readonly string[]> = {
  general: ['execution-orchestrator'],
  debugger: ['investigation-planning', 'debugger-coordinator', 'investigation-roles'],
  analyzer: ['investigation-planning', 'analyzer-coordinator', 'investigation-roles'],
  optimizer: ['investigation-planning', 'optimizer-coordinator', 'investigation-roles'],
};

const ARMED_SKILL_IDS = new Set(Object.values(SKILL_ARMED_BY_PROFILE).flat());

export const FORBIDDEN_SKILL_NAMES = ['ask', 'plan', 'edit', 'bash', 'todo', 'harness', 'classic', 'legacy'] as const;

export function skillCallEntry(id: string): SkillCallEntry {
  return ARMED_SKILL_IDS.has(id) ? 'agent.md-skills' : 'task-matched-or-explicit';
}

export function skillLane(id: string): CanonicalSkillLane | null {
  if ((GENERAL_SKILL_IDS as readonly string[]).includes(id)) return 'general';
  if ((MISSION_KNOWLEDGE_COORDINATOR_SKILL_IDS as readonly string[]).includes(id)) {
    return 'mission-knowledge-coordinator';
  }
  return null;
}

/** A declared audience wins. A skill without one stays visible to every profile. */
export function isSkillVisibleToProfile(profileId: string, _skillId: string, audience?: readonly string[]): boolean {
  if (audience && audience.length > 0) return audience.includes('*') || audience.includes(profileId);
  return true;
}
