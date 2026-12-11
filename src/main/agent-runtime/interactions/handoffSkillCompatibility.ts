import { agentAccessCeiling, type AgentManifestDefinition } from '@shared/types/agentManifest';
import { AppError } from '@shared/errors/appError';
import {
  combineActiveSkillAllowlists,
  isToolAllowedByFrozenAllowlist,
  resolveAgentToolAllowlistFromDefinition,
} from '../orchestration/RuntimeToolPolicy';
import { agentRuntimeConfigService } from '../../settings/agent-manifests/AgentRuntimeConfigService';
import { compileEffectivePolicy } from '../permissions/PolicyCompiler';
import { approvedExecutionOfferForAgent } from '../../sessions/run/handoffSkills';

/**
 * Preflight the existing target profile and declared handoff, not a future execution proof. The target reads the plan;
 * for an investigation it also creates the Tasks that fill the contract's outputs and delegates its independent review.
 */
export function assertDeclaredHandoffSkillCompatibility(input: {
  target: AgentManifestDefinition;
  requiredSkillIds: readonly string[];
  investigation: boolean;
  projectRoot: string | null;
}): void {
  const ids = [...new Set([...input.target.skills, ...input.requiredSkillIds])];
  const skills = ids.map((id) => {
    const skill = agentRuntimeConfigService.loadSkill(id, input.projectRoot ?? undefined, input.target.id);
    if (!skill)
      throw new AppError('SKILL_UNAVAILABLE', `${id} is unavailable to ${input.target.id}; no execution was prepared.`);
    return skill;
  });
  const tools = resolveAgentToolAllowlistFromDefinition(
    input.target.id,
    input.target.tools,
    agentAccessCeiling(input.target),
  );
  const intersection = combineActiveSkillAllowlists(
    tools,
    skills.map((skill) => skill.allowedTools),
  );
  const policy = compileEffectivePolicy(input.projectRoot);
  const requiredTools = input.investigation
    ? ['artifact_read', 'task_create', 'task_update', 'subagent']
    : ['artifact_read'];
  for (const tool of requiredTools) {
    if (
      policy.deniedTools.includes(tool) ||
      !isToolAllowedByFrozenAllowlist(tool, input.target.id, tools) ||
      (intersection !== null && !isToolAllowedByFrozenAllowlist(tool, input.target.id, intersection))
    ) {
      throw new AppError(
        'EXECUTION_OFFER_SKILL_CONFLICT',
        `${input.target.id} cannot use ${tool} under the declared profile, methods and policy. Revise the explicit preparation or plan before approval.`,
      );
    }
  }
}

export function assertExecutionOfferSkillCompatibility(input: {
  sessionId?: string | null;
  agentId: string;
  tools: readonly string[];
  intersection: readonly string[] | null;
  deniedTools: readonly string[];
  preloadedSkillIds: readonly string[];
}): void {
  const offer = approvedExecutionOfferForAgent(input.sessionId, input.agentId);
  if (!offer) return;
  const missing = offer.requiredSkillIds.filter((id) => !input.preloadedSkillIds.includes(id));
  if (missing.length)
    throw new AppError(
      'EXECUTION_OFFER_SKILL_CONFLICT',
      `declared methods were not actually preloaded: ${missing.join(', ')}`,
    );
  const tool = 'artifact_read';
  if (
    input.deniedTools.includes(tool) ||
    !isToolAllowedByFrozenAllowlist(tool, input.agentId, input.tools) ||
    (input.intersection !== null && !isToolAllowedByFrozenAllowlist(tool, input.agentId, input.intersection))
  ) {
    throw new AppError(
      'EXECUTION_OFFER_SKILL_CONFLICT',
      'bound execution cannot read its plan under the prepared tool permissions.',
    );
  }
}
