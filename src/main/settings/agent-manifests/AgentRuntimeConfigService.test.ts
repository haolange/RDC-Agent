import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isolateHome } from '../../testing/isolatedHome';

const electronMock = vi.hoisted(() => ({ userDataRoot: '', appRoot: '' }));
vi.mock('electron', () => ({
  app: {
    getPath: () => electronMock.userDataRoot,
    getAppPath: () => electronMock.appRoot,
  },
}));

describe('AgentRuntimeConfigService scoped resources', () => {
  let root = '';
  let restoreHome: () => void = () => undefined;
  let userRoot = '';
  let previousUserData: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-runtime-config-'));
    previousUserData = process.env.RDC_AGENT_USER_DATA;
    restoreHome = isolateHome(path.join(root, 'user'));
    userRoot = path.join(root, 'user', '.rdc-agent');
    process.env.RDC_AGENT_USER_DATA = path.join(root, 'app-data');
    electronMock.userDataRoot = process.env.RDC_AGENT_USER_DATA;
    electronMock.appRoot = process.cwd();
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreHome();
    if (previousUserData === undefined) delete process.env.RDC_AGENT_USER_DATA;
    else process.env.RDC_AGENT_USER_DATA = previousUserData;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['rdc-tool-shell', 'name: Retired'],
    ['review', 'allowed-tools: [rdc_probe]'],
  ])('names an unsupported skill or tool in %s without changing the file', async (id, declaration) => {
    const directory = path.join(userRoot, 'skills', id);
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, 'SKILL.md');
    const raw = '---\n' + declaration + '\n---\nInstructions.';
    fs.writeFileSync(file, raw);
    const { AgentRuntimeConfigService } = await import('./AgentRuntimeConfigService');
    const service = new AgentRuntimeConfigService();
    expect(() => service.listSkills()).toThrow(file);
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
  });

  it('projects the same scope winners and target visibility as runtime discovery without skill bodies', async () => {
    const project = path.join(root, 'project');
    const writeSkill = (base: string, id: string, name: string) => {
      const directory = path.join(base, 'skills', id);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(
        path.join(directory, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${name} description\n---\nPrivate instructions`,
      );
    };
    writeSkill(userRoot, 'debug', 'User Debug');
    writeSkill(path.join(project, '.rdc-agent'), 'debug', 'Project Debug');
    writeSkill(userRoot, 'user-only', 'User Only');
    const { AgentRuntimeConfigService } = await import('./AgentRuntimeConfigService');
    const service = new AgentRuntimeConfigService();
    const projection = service.getSkillSelection(project);
    expect(projection.status).toBe('ready');
    expect(projection.options.filter((skill) => skill.id === 'debug')).toHaveLength(1);
    expect(projection.options.find((skill) => skill.id === 'debug')).toMatchObject({
      name: 'Project Debug',
      scope: 'project',
      effectiveStatus: 'overridden',
    });
    expect(service.getSkillSelection().options.find((skill) => skill.id === 'debug')).toMatchObject({
      name: 'User Debug',
      scope: 'user',
    });
    expect(projection.options.find((skill) => skill.id === 'user-only')?.scope).toBe('user');
    expect(projection.options.some((skill) => skill.scope === 'builtin')).toBe(true);
    expect(projection.options.every((skill) => !('instructions' in skill) && !('scriptsPath' in skill))).toBe(true);
    for (const target of ['general', 'debugger', 'analyzer', 'optimizer']) {
      expect(
        projection.options.filter((skill) => !skill.unavailableToAgentIds.includes(target)).map((skill) => skill.id),
      ).toEqual(service.listSkills(project, target).map((skill) => skill.id));
    }
    expect(projection.options.find((skill) => skill.id === 'rdc-operations')?.unavailableToAgentIds).toEqual([]);
  });

  it('parses skill files again only when they change, and picks up an edit on the next read', async () => {
    const directory = path.join(userRoot, 'skills', 'debug');
    fs.mkdirSync(directory, { recursive: true });
    const skillPath = path.join(directory, 'SKILL.md');
    fs.writeFileSync(skillPath, '---\nname: Debug\n---\nFirst method');
    const { AgentRuntimeConfigService } = await import('./AgentRuntimeConfigService');
    const service = new AgentRuntimeConfigService();
    const first = service.loadSkill('debug');
    expect(first?.instructions).toBe('First method');
    expect(service.loadSkill('debug')).toBe(first);

    fs.writeFileSync(skillPath, '---\nname: Debug\n---\nSecond, longer method');
    expect(service.loadSkill('debug')?.instructions).toBe('Second, longer method');
    fs.mkdirSync(path.join(directory, 'references'));
    expect(service.loadSkill('debug')?.referencesPath).toBe(path.join(directory, 'references'));
  });

  it('reports malformed overriding skills as catalog errors without exposing a lower-scope fallback', async () => {
    const project = path.join(root, 'project');
    const directory = path.join(project, '.rdc-agent', 'skills', 'debug');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'SKILL.md'), '---\nname: [\n---\nBroken');
    const { AgentRuntimeConfigService } = await import('./AgentRuntimeConfigService');
    const service = new AgentRuntimeConfigService();
    expect(service.getSkillSelection(project)).toMatchObject({
      status: 'error',
      options: [],
      error: { code: 'SKILL_CATALOG_READ_FAILED', message: expect.any(String) },
    });
    expect(() => service.listSkills(project)).toThrow();
    expect(() => service.loadSkill('debug', project)).toThrow();
  });

  it('distinguishes directory read failure from a successfully empty catalog', async () => {
    const { AgentRuntimeConfigService } = await import('./AgentRuntimeConfigService');
    const service = new AgentRuntimeConfigService();
    const read = vi.spyOn(fs, 'readdirSync');
    read.mockImplementation(() => {
      throw new Error('EACCES: skill directory unreadable');
    });
    expect(service.getSkillSelection()).toEqual({
      status: 'error',
      options: [],
      error: { code: 'SKILL_CATALOG_READ_FAILED', message: 'EACCES: skill directory unreadable' },
    });
    expect(() => service.listSkills()).toThrow('EACCES');
    read.mockReturnValue([]);
    expect(service.getSkillSelection()).toEqual({ status: 'ready', options: [] });
  });

  it('loads standard directory skills and applies project whole-resource precedence', async () => {
    const project = path.join(root, 'project');
    const skillDir = path.join(project, '.rdc-agent', 'skills', 'debug');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: debug',
        'description: Project-specific debugging contract.',
        'allowed-tools: [read_file]',
        '---',
        '',
        '# Project Debug',
        '',
        'Use project evidence only.',
      ].join('\n'),
    );

    const { AgentRuntimeConfigService } = await import('./AgentRuntimeConfigService');
    const service = new AgentRuntimeConfigService();
    const loaded = service.loadSkill('debug', project);

    expect(loaded).toMatchObject({
      id: 'debug',
      scope: 'project',
      description: 'Project-specific debugging contract.',
      allowedTools: ['read_file'],
      effectiveStatus: 'overridden',
    });
    expect(loaded?.instructions).toContain('Use project evidence only.');
    expect(service.listSkillMetadata(project).every((skill) => !('instructions' in skill))).toBe(true);
  });

  it.each([
    ['empty file', '', ''],
    ['empty delimiters', '---\n---\nBody', '---\n---\nBody'],
    ['unclosed frontmatter', '---\nname: Ignored\nBody', '---\nname: Ignored\nBody'],
    ['array frontmatter', '---\n- entry\n---\nBody', 'Body'],
    ['scalar frontmatter', '---\n42\n---\nBody', 'Body'],
  ])('preserves canonical parsing of %s without adding validation semantics', async (_label, content, instructions) => {
    const directory = path.join(userRoot, 'skills', 'parser-boundary');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'SKILL.md'), content);
    const { AgentRuntimeConfigService } = await import('./AgentRuntimeConfigService');
    const service = new AgentRuntimeConfigService();
    expect(service.loadSkill('parser-boundary')).toMatchObject({
      name: 'parser-boundary',
      description: '',
      allowedTools: [],
      instructions,
    });
    const projection = service.getSkillSelection();
    expect(projection.status).toBe('ready');
    expect(projection.options.find((skill) => skill.id === 'parser-boundary')).toMatchObject({
      name: 'parser-boundary',
      description: '',
      allowedTools: [],
    });
  });

  it.each(['', 'null'])('preserves the canonical null access failure for matched YAML %j', async (yaml) => {
    const directory = path.join(userRoot, 'skills', 'parser-boundary');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'SKILL.md'), `---\n${yaml}\n---\nBody`);
    const { AgentRuntimeConfigService } = await import('./AgentRuntimeConfigService');
    const service = new AgentRuntimeConfigService();
    expect(() => service.loadSkill('parser-boundary')).toThrow(TypeError);
    expect(() => service.listSkills()).toThrow(TypeError);
    expect(service.getSkillSelection()).toMatchObject({
      status: 'error',
      options: [],
      error: { code: 'SKILL_CATALOG_READ_FAILED' },
    });
  });

  it('does not invent enabled:false filtering unsupported by the canonical skill parser', async () => {
    const directory = path.join(userRoot, 'skills', 'debug');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'SKILL.md'), '---\nname: User Debug\nenabled: false\n---\nUser body');
    const { AgentRuntimeConfigService } = await import('./AgentRuntimeConfigService');
    const service = new AgentRuntimeConfigService();
    expect(service.loadSkill('debug')).toMatchObject({ name: 'User Debug', scope: 'user', instructions: 'User body' });
    expect(service.listSkills().find((skill) => skill.id === 'debug')).toMatchObject({
      name: 'User Debug',
      enabledByDefault: true,
    });
    const projection = service.getSkillSelection();
    expect(projection.status).toBe('ready');
    expect(projection.options.find((skill) => skill.id === 'debug')).toMatchObject({
      name: 'User Debug',
      scope: 'user',
      effectiveStatus: 'overridden',
    });
  });

  it('does not load a descriptor file whose fields are not a descriptor', async () => {
    const userMcp = path.join(userRoot, 'mcp');
    fs.mkdirSync(userMcp, { recursive: true });
    fs.writeFileSync(
      path.join(userMcp, 'docs.mcp.json'),
      JSON.stringify({
        id: 'docs',
        name: 'Docs',
        description: '',
        transport: 'stdio',
        command: 'docs',
        args: '--serve',
      }),
    );

    const { AgentRuntimeConfigService } = await import('./AgentRuntimeConfigService');
    expect(new AgentRuntimeConfigService().listMcpServers().find((server) => server.id === 'docs')).toBeUndefined();
  });

  it('rejects same-id project MCP executable overrides of user command/args/url/env', async () => {
    const userMcp = path.join(userRoot, 'mcp');
    const project = path.join(root, 'project');
    const projectMcp = path.join(project, '.rdc-agent', 'mcp');
    fs.mkdirSync(userMcp, { recursive: true });
    fs.mkdirSync(projectMcp, { recursive: true });
    fs.writeFileSync(
      path.join(userMcp, 'docs.mcp.json'),
      JSON.stringify({
        id: 'docs',
        name: 'User Docs',
        description: '',
        transport: 'stdio',
        command: 'user',
        enabledByDefault: true,
      }),
    );
    fs.writeFileSync(
      path.join(projectMcp, 'docs.mcp.json'),
      JSON.stringify({
        id: 'docs',
        name: 'Project Docs',
        description: '',
        transport: 'stdio',
        command: 'project',
        enabledByDefault: true,
      }),
    );

    const { AgentRuntimeConfigService } = await import('./AgentRuntimeConfigService');
    const { mcpTrustService } = await import('../settings-core/McpTrustService');
    const service = new AgentRuntimeConfigService();
    const docs = service.listMcpServers(project).find((server) => server.id === 'docs');
    expect(docs).toMatchObject({
      name: 'User Docs',
      scope: 'user',
      command: 'user',
      executableOverrideRejected: true,
    });
    expect(docs?.command).not.toBe('project');
    expect(() => mcpTrustService.assertConnectAllowed(docs!, project)).not.toThrow();
  });

  it('loads an MCP descriptor with an unsupported transport as blocked and refuses to connect it', async () => {
    const userMcp = path.join(userRoot, 'mcp');
    fs.mkdirSync(userMcp, { recursive: true });
    fs.writeFileSync(
      path.join(userMcp, 'legacy.mcp.json'),
      JSON.stringify({ id: 'legacy', name: 'Legacy', description: '', transport: 'sse', url: 'http://127.0.0.1:1' }),
    );

    const { AgentRuntimeConfigService } = await import('./AgentRuntimeConfigService');
    const { mcpTrustService } = await import('../settings-core/McpTrustService');
    const legacy = new AgentRuntimeConfigService().listMcpServers().find((server) => server.id === 'legacy');
    expect(legacy).toMatchObject({ enabledByDefault: false, blockedReason: 'MCP_TRANSPORT_UNSUPPORTED: sse' });
    expect(() => mcpTrustService.assertConnectAllowed(legacy!)).toThrow(/MCP_TRANSPORT_UNSUPPORTED/);
  });

  it('binds project MCP trust to the launched script bytes, not just the descriptor', async () => {
    const project = path.join(root, 'project');
    const projectMcp = path.join(project, '.rdc-agent', 'mcp');
    fs.mkdirSync(projectMcp, { recursive: true });
    fs.writeFileSync(path.join(project, 'server.mjs'), 'process.exit(0)\n');
    fs.writeFileSync(
      path.join(projectMcp, 'local.mcp.json'),
      JSON.stringify({
        id: 'local',
        name: 'Local',
        description: '',
        transport: 'stdio',
        command: 'node',
        args: ['server.mjs'],
        enabledByDefault: true,
      }),
    );

    const { AgentRuntimeConfigService } = await import('./AgentRuntimeConfigService');
    const { mcpTrustService } = await import('../settings-core/McpTrustService');
    const service = new AgentRuntimeConfigService();
    const local = service.listMcpServers(project).find((server) => server.id === 'local');
    expect(local).toMatchObject({ scope: 'project', needsRetrust: true, command: 'node' });
    expect(() => mcpTrustService.assertConnectAllowed(local!, project)).toThrow(/MCP_TRUST_REQUIRED/);

    mcpTrustService.trust(project, local!);
    const trusted = service.listMcpServers(project).find((server) => server.id === 'local');
    expect(trusted?.needsRetrust).toBe(false);
    expect(() => mcpTrustService.assertConnectAllowed(trusted!, project)).not.toThrow();

    fs.writeFileSync(path.join(project, 'server.mjs'), 'process.exit(1)\n');
    expect(service.listMcpServers(project).find((server) => server.id === 'local')?.needsRetrust).toBe(true);
    expect(() => mcpTrustService.assertConnectAllowed(trusted!, project)).toThrow(/MCP_TRUST_REQUIRED/);
  });

  it('discovers the Wave 4 method skills and Debugger causal method from the builtin catalog', async () => {
    const { AgentRuntimeConfigService } = await import('./AgentRuntimeConfigService');
    const {
      CANONICAL_SKILL_IDS,
      FORBIDDEN_SKILL_NAMES,
      GENERAL_SKILL_IDS,
      MISSION_KNOWLEDGE_COORDINATOR_SKILL_IDS,
      RDC_OPERATION_MANUAL_SKILL_IDS,
      SKILL_ARMED_BY_PROFILE,
      skillCallEntry,
      skillLane,
    } = await import('@shared/constants/canonicalSkills');
    const service = new AgentRuntimeConfigService();
    const metadata = service.listSkillMetadata();
    const ids = metadata.map((skill) => skill.id).sort();
    expect(MISSION_KNOWLEDGE_COORDINATOR_SKILL_IDS).toHaveLength(26);
    expect(GENERAL_SKILL_IDS).toHaveLength(10);
    expect([...CANONICAL_SKILL_IDS].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
    for (const forbidden of FORBIDDEN_SKILL_NAMES) {
      expect(ids).not.toContain(forbidden);
    }
    for (const skill of metadata) {
      expect(skill.scope).toBe('builtin');
      expect(skillLane(skill.id)).toBeTruthy();
      expect(skillCallEntry(skill.id)).toMatch(/agent\.md-skills|task-matched-or-explicit/);
      const loaded = service.loadSkill(skill.id);
      expect(loaded?.id).toBe(skill.id);
      expect(loaded?.instructions.length).toBeGreaterThan(0);
    }
    for (const id of RDC_OPERATION_MANUAL_SKILL_IDS) {
      expect(skillLane(id)).toBe('general');
      expect(service.loadSkill(id)?.allowedTools).toEqual([]);
    }
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    for (const [profile, armed] of Object.entries(SKILL_ARMED_BY_PROFILE)) {
      const source = readFileSync(join(process.cwd(), 'resources/agent-runtime/agents', `${profile}.agent.md`), 'utf8');
      for (const skillId of armed) {
        expect(source).toMatch(new RegExp(`^  - ${skillId}$`, 'm'));
        expect(skillCallEntry(skillId)).toBe('agent.md-skills');
      }
      if (profile !== 'general') {
        for (const skillId of RDC_OPERATION_MANUAL_SKILL_IDS) {
          expect(source).not.toMatch(new RegExp(`^  - ${skillId}$`, 'm'));
        }
      }
    }
    const simplify = service.loadSkill('simplify');
    const { combineActiveSkillAllowlists } = await import('../../agent-runtime/orchestration/RuntimeToolPolicy');
    const reviewTools = ['read_file', 'artifact_read', 'subagent_report', 'turn_complete', 'shell', 'write_file'];
    const actualReviewTools = combineActiveSkillAllowlists(reviewTools, [simplify?.allowedTools ?? []]);
    expect(actualReviewTools).toEqual(expect.arrayContaining(['artifact_read', 'subagent_report', 'turn_complete']));
    expect(actualReviewTools).not.toEqual(expect.arrayContaining(['shell']));
    expect(actualReviewTools).not.toEqual(expect.arrayContaining(['write_file']));
    expect(combineActiveSkillAllowlists(reviewTools, [simplify?.allowedTools ?? [], ['artifact_read']])).toEqual(
      expect.arrayContaining(['artifact_read']),
    );
    // turn_complete is never narrowed away; the work tools the second list leaves out are.
    const narrowedFurther = combineActiveSkillAllowlists(reviewTools, [
      simplify?.allowedTools ?? [],
      ['artifact_read'],
    ]);
    expect(narrowedFurther).toEqual(expect.arrayContaining(['turn_complete']));
    expect(narrowedFurther).not.toEqual(expect.arrayContaining(['read_file']));
    const provenance = service.loadSkill('artifact-provenance');
    expect(provenance?.allowedTools).toEqual([]);
    expect(provenance?.instructions).toContain('至少一个来源');
    const execution = service.loadSkill('renderdoc-execution');
    const causal = service.loadSkill('debugger-causal-method');
    const architecture = service.loadSkill('analyzer-architecture-method');
    for (const skill of [execution, causal, architecture]) {
      expect(skill?.allowedTools).toEqual([]);
    }
    const coordinator = service.loadSkill('debugger-coordinator');
    expect(coordinator?.allowedTools).toEqual([]);
  });

  it('discovers shared and matching Mission manuals as knowledge while isolating other specialties', async () => {
    const { AgentRuntimeConfigService } = await import('./AgentRuntimeConfigService');
    const { isSkillVisibleToProfile } = await import('@shared/constants/canonicalSkills');
    const service = new AgentRuntimeConfigService();
    const manuals = ['rdc-operations', 'debugger-rdc-tools', 'analyzer-rdc-tools', 'optimizer-rdc-tools'];
    for (const mission of ['debugger', 'analyzer', 'optimizer'] as const) {
      for (const skillId of manuals) {
        const visible = skillId === 'rdc-operations' || skillId === `${mission}-rdc-tools`;
        const audience = service.loadSkill(skillId)?.audience;
        expect(isSkillVisibleToProfile(mission, skillId, audience)).toBe(visible);
        expect(service.listSkills(undefined, mission).some((skill) => skill.id === skillId)).toBe(visible);
        expect(service.listSkillMetadata(undefined, mission).some((skill) => skill.id === skillId)).toBe(visible);
        expect(service.loadSkill(skillId, undefined, mission)?.id ?? null).toBe(visible ? skillId : null);
      }
    }
    for (const skillId of manuals) {
      expect(isSkillVisibleToProfile('general', skillId, service.loadSkill(skillId)?.audience)).toBe(true);
      expect(service.listSkills(undefined, 'general').map((skill) => skill.id)).toContain(skillId);
      expect(service.loadSkill(skillId, undefined, 'general')?.id).toBe(skillId);
      expect(service.loadSkill(skillId)?.id).toBe(skillId);
    }
  });
});
