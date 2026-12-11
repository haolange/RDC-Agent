import { beforeEach, expect, it, vi } from 'vitest';
import { assertDeclaredHandoffSkillCompatibility } from './handoffSkillCompatibility';
import type { AgentManifestDefinition } from '@shared/types/agentManifest';

const mock = vi.hoisted(() => ({ load: vi.fn(), policy: vi.fn() }));
vi.mock('../../settings/agent-manifests/AgentRuntimeConfigService', () => ({
  agentRuntimeConfigService: { loadSkill: mock.load },
}));
vi.mock('../permissions/PolicyCompiler', () => ({ compileEffectivePolicy: mock.policy }));
vi.mock('../../sessions/run/handoffSkills', () => ({ approvedExecutionOfferForAgent: () => null }));

const target = {
  id: 'general',
  skills: ['execution-method'],
  tools: ['artifact_read', 'task', 'subagent'],
} as AgentManifestDefinition;
beforeEach(() => {
  vi.clearAllMocks();
  mock.load.mockImplementation((id: string) => ({
    id,
    sourceHash: 'a'.repeat(64),
    instructions: 'Compare both documents.',
    allowedTools: [],
  }));
  mock.policy.mockReturnValue({ deniedTools: [] });
});
it('accepts explicit preparation without collecting child methods or modifying declarations', () => {
  const requiredSkillIds = ['comparison-method'];
  assertDeclaredHandoffSkillCompatibility({ target, requiredSkillIds, investigation: true, projectRoot: null });
  expect(requiredSkillIds).toEqual(['comparison-method']);
  expect(mock.load.mock.calls.map((call) => call[0])).toEqual(['execution-method', 'comparison-method']);
});
it('requires an investigation target to create Tasks and delegate its review, and a plain plan only to read it', () => {
  const reader = { ...target, tools: ['artifact_read', 'task'] } as AgentManifestDefinition;
  expect(() =>
    assertDeclaredHandoffSkillCompatibility({
      target: reader,
      requiredSkillIds: [],
      investigation: true,
      projectRoot: null,
    }),
  ).toThrow('cannot use subagent');
  assertDeclaredHandoffSkillCompatibility({
    target: reader,
    requiredSkillIds: [],
    investigation: false,
    projectRoot: null,
  });
});
it('rejects unavailable methods and tool intersection or policy conflicts', () => {
  const input = { target, requiredSkillIds: ['comparison-method'], investigation: true, projectRoot: null };
  mock.load.mockReturnValue(null);
  expect(() => assertDeclaredHandoffSkillCompatibility(input)).toThrow('SKILL_UNAVAILABLE');
  mock.load.mockReturnValue({ allowedTools: ['read_file'] });
  expect(() => assertDeclaredHandoffSkillCompatibility(input)).toThrow('artifact_read');
  mock.load.mockReturnValue({ allowedTools: [] });
  mock.policy.mockReturnValue({ deniedTools: ['task_create'] });
  expect(() => assertDeclaredHandoffSkillCompatibility(input)).toThrow('task_create');
});
