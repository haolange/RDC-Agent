import { createRequire } from 'module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
require('./register-ts-source.cjs');

const { parseAgentMarkdownStrict } = require('../src/main/settings/agent-manifests/agentManifestParse.ts');
const { diagnoseManifestToolTokens } = require('../src/shared/constants/agentToolTokens.ts');
const { RDC_OPERATION_MANUAL_SKILL_IDS } = require('../src/shared/constants/canonicalSkills.ts');

export const BUILTIN_AGENT_IDS = [
  'general',
  'debugger',
  'analyzer',
  'optimizer',
  'investigator',
  'executor',
  'verifier',
  'researcher',
  'reporter',
  'shader-analyst',
  'structure-analyst',
  'pixel-analyst',
];
const INTERNAL_PROFILE_SKILLS = {
  investigator: ['renderdoc-investigation', 'artifact-provenance'],
  verifier: ['skeptic-review', 'artifact-provenance'],
  researcher: ['knowledge-retrieval'],
  reporter: ['report-composition', 'artifact-provenance'],
  'shader-analyst': ['shader-ir-analysis', 'artifact-provenance'],
  'structure-analyst': ['pass-graph-analysis', 'resource-versioning', 'cross-capture-alignment', 'artifact-provenance'],
  'pixel-analyst': ['pixel-forensics', 'artifact-provenance'],
};
/** Kinds a delegated internal Agent may record into its parent's investigation; any other kind is denied. */
const INTERNAL_PROFILE_WRITES = {
  investigator: ['claim', 'experiment'],
  verifier: ['challenge'],
  reporter: ['report', 'visual_report'],
  researcher: ['knowledge_proposal'],
  'shader-analyst': ['claim'],
  'structure-analyst': ['claim'],
  'pixel-analyst': ['claim'],
};
/** Who carries which method: Missions plan with it and General executes with it, so both preload it. */
const ROLES_SKILL = 'investigation-roles';
export const ROOT_SKILL_IDS = [
  'execution-orchestrator',
  'debugger-coordinator',
  'analyzer-coordinator',
  'optimizer-coordinator',
];

const MISSION_SKILL = {
  debugger: 'debugger-coordinator',
  analyzer: 'analyzer-coordinator',
  optimizer: 'optimizer-coordinator',
};

const MISSION_NAMES = {
  debugger: 'Debugger',
  analyzer: 'Analyzer',
  optimizer: 'Optimizer',
};

const FORBIDDEN_TOOL_TOKENS = ['todo', 'bash', 'search_codebase', 'handoff', 'agent', 'agent_handoff'];
const MISSION_FORBIDDEN_TOOLS = [
  'write',
  'edit',
  'git',
  'file-manage',
  'shell',
  'interpreter',
  'code_interpreter',
  'output',
  'output_register',
  // Missions orchestrate planning: capture observation is delegated to executor under a delegated lease.
  'rdc_probe',
  'rdcProbe',
  // Missions plan what the work owes; General creates the Tasks once execution starts.
  'task',
  'task_create',
  'task_update',
  // Knowledge and web retrieval are delegated to researcher.
  'web',
  'web_fetch',
  'web_search',
  'knowledge',
  'knowledge_browse',
  'knowledge_search',
  'knowledge_read',
  'knowledge_compile',
  'knowledge_candidate_create',
];
const GENERAL_REQUIRED_TOOLS = [
  'read',
  'search',
  'web',
  'shell',
  'write',
  'edit',
  'git',
  'file-manage',
  'task',
  'output',
  'subagent',
  'tool_search',
  'knowledge',
  'investigation',
];
const MISSION_REQUIRED_TOOLS = [
  'read',
  'search',
  'askUser',
  // Declares partial or blocked planning and the report written when the user returns.
  'turn_complete',
  'planArtifact',
  'investigation',
];

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

export function extractFrontmatterScalar(source, key) {
  const match = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(source);
  assert(match, `manifest must declare ${key}`);
  return match[1].trim().replace(/^["']|["']$/g, '');
}

function extractSkillAllowedTools(source) {
  const match = /^allowed-tools:\s*\n([\s\S]*?)(?:\n[a-z][\w-]*:|\n---)/m.exec(source);
  if (!match) return [];
  return Array.from(match[1].matchAll(/-\s+([\w-]+)/g), (entry) => entry[1]);
}

function assertIncludesAll(values, required, label) {
  for (const value of required) {
    assert(values.includes(value), `${label} must include ${value}.`);
  }
}

function assertIncludesNone(values, forbidden, label) {
  for (const value of forbidden) {
    assert(!values.includes(value), `${label} must not include ${value}.`);
  }
}

export function assertParsedHandoffs(handoffs, label) {
  assert(Array.isArray(handoffs), `${label} handoffs must be an array.`);
  for (const [index, handoff] of handoffs.entries()) {
    assert(handoff && typeof handoff === 'object', `${label} handoffs[${index}] must be an object.`);
    assert(
      typeof handoff.label === 'string' && handoff.label.trim(),
      `${label} handoffs[${index}].label must be non-empty.`,
    );
    assert(
      typeof handoff.agent === 'string' && handoff.agent.trim(),
      `${label} handoffs[${index}].agent must be non-empty.`,
    );
    assert(
      typeof handoff.prompt === 'string' && handoff.prompt.trim(),
      `${label} handoffs[${index}].prompt must be non-empty.`,
    );
    if (handoff.send !== undefined) {
      assert(typeof handoff.send === 'boolean', `${label} handoffs[${index}].send must be a boolean.`);
    }
    if (handoff.surface !== undefined) {
      assert(
        ['turn-end', 'plan-gate', 'hidden'].includes(handoff.surface),
        `${label} handoffs[${index}].surface is invalid.`,
      );
    }
    if (handoff.requiredToolIds !== undefined) {
      assert(Array.isArray(handoff.requiredToolIds), `${label} handoffs[${index}].requiredToolIds must be an array.`);
      assert(
        handoff.requiredToolIds.every((id) => typeof id === 'string' && id.trim()),
        `${label} handoffs[${index}].requiredToolIds must be non-empty strings.`,
      );
    }
    if (handoff.model !== undefined) {
      assert(
        typeof handoff.model === 'string' && handoff.model.trim(),
        `${label} handoffs[${index}].model must be a non-empty string.`,
      );
    }
    if (handoff.requiredSkillIds !== undefined) {
      assert(Array.isArray(handoff.requiredSkillIds), `${label} handoffs[${index}].requiredSkillIds must be an array.`);
      assert(
        handoff.requiredSkillIds.every((id) => typeof id === 'string' && id.trim()),
        `${label} handoffs[${index}].requiredSkillIds must be non-empty strings.`,
      );
    }
  }
}

export function assertParsedProfileContracts(id, definition) {
  const tools = definition.tools ?? [];
  const skills = definition.skills ?? [];
  const agents = definition.agents ?? [];
  const handoffs = definition.handoffs ?? [];
  const tokenDiagnostics = diagnoseManifestToolTokens(tools);
  assert(
    tokenDiagnostics.length === 0,
    `${id} tools failed diagnoseManifestToolTokens: ${tokenDiagnostics.map((entry) => `${entry.token}: ${entry.message}`).join('; ')}`,
  );
  assert(definition.target === 'rdc-agent', `${id} target must be rdc-agent`);
  assertIncludesNone(tools, FORBIDDEN_TOOL_TOKENS, `${id} tools`);
  // Builtin tools are sent from the first request; tool_search only finds the MCP tools a profile can reach.
  assert(
    !tools.includes('tool_search') || tools.some((token) => token === 'mcp' || token.startsWith('mcp__')),
    `${id} declares tool_search but can reach no MCP tool for it to find`,
  );
  assertParsedHandoffs(handoffs, id);

  if (id === 'executor') {
    // The one internal Agent that operates the live replay, and only through a parent's delegated lease.
    assert(definition.userInvocable === false, 'executor must be an internal Agent');
    assert(definition.accessCeiling === 'full', 'executor must keep the full ceiling its delegating turn narrows');
    assertIncludesAll(skills, ['rdc-tool-shell', 'artifact-provenance'], 'executor skills');
    assertIncludesAll(tools, ['shell', 'rdcProbe', 'runtimeContext'], 'executor tools');
    assertIncludesNone(tools, ['subagent', 'write', 'edit', 'git', 'file-manage', 'web'], 'executor tools');
    assert(handoffs.length === 0 && agents.length === 0, 'executor must not delegate or hand off');
    assert(
      JSON.stringify(definition.investigationWrites ?? []) ===
        JSON.stringify(['world_state', 'evidence', 'experiment']),
      'executor investigation-writes must be [world_state, evidence, experiment]',
    );
    return;
  }

  if (Object.hasOwn(INTERNAL_PROFILE_SKILLS, id)) {
    assert(definition.userInvocable === false, `${id} must be an internal Agent`);
    assert(definition.accessCeiling === 'read-only', `${id} must have a read-only ceiling`);
    assertIncludesAll(skills, INTERNAL_PROFILE_SKILLS[id], `${id} skills`);
    assertIncludesNone(
      tools,
      [
        'shell',
        'rdc_probe',
        'subagent',
        'knowledge',
        'knowledge_candidate_create',
        'knowledge_write',
        'knowledge_promote',
      ],
      `${id} tools`,
    );
    assert(handoffs.length === 0 && agents.length === 0, `${id} must not delegate or hand off`);
    const writes = INTERNAL_PROFILE_WRITES[id] ?? [];
    assert(
      JSON.stringify(definition.investigationWrites ?? []) === JSON.stringify(writes),
      `${id} investigation-writes must be [${writes.join(', ')}]`,
    );
    assert(
      tools.includes('investigation_write') === writes.length > 0,
      `${id} holds investigation_write exactly when it declares investigation-writes`,
    );
    return;
  }

  if (id === 'general') {
    assert(definition.name === 'General', 'general name must be General');
    assertIncludesAll(tools, GENERAL_REQUIRED_TOOLS, 'General tools');
    assert(skills.includes('execution-orchestrator'), 'General must arm execution-orchestrator');
    assert(definition.maxTurns === undefined, 'General must not impose a default max-turns ceiling');
    assert(
      !agents.some((agent) => ['debugger', 'analyzer', 'optimizer'].includes(agent)),
      'General agents must not list a Mission: a Mission plans and closes on its report contract, never as a delegated child',
    );
    assert(handoffs.length === 0, 'General handoffs must be empty');
    assert(definition.accessCeiling === undefined, 'General omits access-ceiling and therefore keeps the full ceiling');
    assert(
      definition.completionContract === undefined,
      'General omits completion-contract and therefore keeps final-answer',
    );
    return;
  }

  assert(definition.name === MISSION_NAMES[id], `${id} name must be ${MISSION_NAMES[id]}`);
  assertIncludesAll(tools, MISSION_REQUIRED_TOOLS, `${id} tools`);
  assertIncludesNone(tools, MISSION_FORBIDDEN_TOOLS, `${id} tools`);
  assert(skills.includes(MISSION_SKILL[id]), `${id} must arm ${MISSION_SKILL[id]}`);
  assert(skills.includes(ROLES_SKILL), `${id} must arm ${ROLES_SKILL}`);
  assert(agents.includes('general'), `${id} agents must include general`);
  assert(agents.includes('executor'), `${id} agents must include executor for capture observation`);
  assert(agents.includes('researcher'), `${id} agents must include researcher for knowledge and web retrieval`);
  const execute = handoffs.find((entry) => entry.agent === 'general' && entry.label === 'Implement Plan');
  assert(execute, `${id} must declare Implement Plan`);
  assert(execute.labelTranslations?.['zh-CN'] === '执行计划', `${id} must declare its Chinese execution label`);
  assert(execute.send === true, `${id} Implement Plan must send`);
  assert(execute.surface === 'plan-gate', `${id} Implement Plan must be offered only at the plan gate`);
  assert(definition.accessCeiling === 'read-only', `${id} access-ceiling must be read-only`);
  assert(
    definition.completionContract === 'investigation-report',
    `${id} completion-contract must be investigation-report`,
  );
  assert(
    Array.isArray(execute.requiredSkillIds) && execute.requiredSkillIds.includes(ROLES_SKILL),
    `${id} Implement Plan must preload ${ROLES_SKILL}`,
  );
  assert(
    Array.isArray(execute.requiredToolIds) && execute.requiredToolIds.includes('investigation_write'),
    `${id} Implement Plan must preactivate investigation writes`,
  );
}

export function assertManifestSourceContracts(id, source, filePath) {
  const parsed = parseAgentMarkdownStrict(source, filePath, id, 't', true);
  assert(parsed.ok, `${id} failed strict manifest parse: ${parsed.reason}`);
  assertParsedProfileContracts(id, parsed.definition);
  return parsed.definition;
}

/** A method belongs to the Agent that preloads it; handing it to General would make the orchestrator do that work. */
function assertHandoffsCarryOrchestrationOnly(definitions) {
  const delegatedMethods = new Set(RDC_OPERATION_MANUAL_SKILL_IDS);
  for (const definition of definitions.values()) {
    if (definition.userInvocable === false)
      for (const skillId of definition.skills ?? []) delegatedMethods.add(skillId);
  }
  for (const [id, definition] of definitions) {
    for (const handoff of definition.handoffs ?? []) {
      if (handoff.agent !== 'general') continue;
      for (const skillId of handoff.requiredSkillIds ?? []) {
        assert(
          !delegatedMethods.has(skillId),
          `${id} hands General ${skillId}, a method its delegated Agents carry; route it through ${ROLES_SKILL}`,
        );
      }
    }
  }
}

export function assertBuiltinProfileContracts(repoRoot) {
  const agentsDir = path.join(repoRoot, 'resources', 'agent-runtime', 'agents');
  const skillsDir = path.join(repoRoot, 'resources', 'agent-runtime', 'skills');

  const definitions = new Map();
  for (const id of BUILTIN_AGENT_IDS) {
    const filePath = path.join(agentsDir, `${id}.agent.md`);
    assert(fs.existsSync(filePath), `missing builtin agent ${id}`);
    const source = fs.readFileSync(filePath, 'utf8');
    definitions.set(id, assertManifestSourceContracts(id, source, filePath));
  }
  assertHandoffsCarryOrchestrationOnly(definitions);

  for (const skillId of ROOT_SKILL_IDS) {
    const filePath = path.join(skillsDir, skillId, 'SKILL.md');
    assert(fs.existsSync(filePath), `missing root skill ${skillId}`);
    const source = fs.readFileSync(filePath, 'utf8');
    const name = extractFrontmatterScalar(source, 'name');
    assert(name === skillId, `${skillId} name must equal its directory id`);
    assertIncludesNone(extractSkillAllowedTools(source), FORBIDDEN_TOOL_TOKENS, `${skillId} allowed-tools`);
    if (skillId !== 'execution-orchestrator') {
      assert(
        extractFrontmatterScalar(source, 'investigation-mission') === skillId.replace('-coordinator', ''),
        `${skillId} must declare its investigation-mission`,
      );
    }
  }
}
