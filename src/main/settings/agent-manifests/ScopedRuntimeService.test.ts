import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HookEngine } from '../../hooks/HookEngine';
import { isolateHome } from '../../testing/isolatedHome';
import { appPathService } from '../../runtime/AppPathService';
import { ScopedRuntimeService } from './ScopedRuntimeService';
import { agentRuntimeConfigService } from './AgentRuntimeConfigService';

let home = '';
let userData = '';
let restoreHome: () => void = () => undefined;
const service = new ScopedRuntimeService();

beforeEach(() => {
  home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-runtime-home-')), '.gpu-agent');
  fs.mkdirSync(home);
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-runtime-data-'));
  restoreHome = isolateHome(path.dirname(home));
  process.env.GPU_AGENT_USER_DATA = userData;
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(path.dirname(home), { recursive: true, force: true });
  fs.rmSync(userData, { recursive: true, force: true });
  restoreHome();
  delete process.env.GPU_AGENT_USER_DATA;
});

describe('ScopedRuntimeService', () => {
  it.each([
    ['agent', '---\ntools: [texture.get_pixel]\n---\nInstructions.'],
    ['skill', '---\nallowed-tools: [event.get_action_tree]\n---\nInstructions.'],
    ['hook', 'matcher:\n  tools: [mesh.get_post_vs_data]'],
    ['policy', 'approvalFloorByTool:\n  shader.edit_and_replace: user'],
  ] as const)('rejects an operation name used as a tool before overwriting a %s resource', (kind, content) => {
    const request = { kind, scope: 'user' as const, id: 'review' };
    const saved = service.upsert({
      ...request,
      content: kind === 'agent' || kind === 'skill' ? '---\nname: Review\n---\nInstructions.' : 'id: review',
    });
    expect(() => service.upsert({ ...request, content })).toThrow('names the GPU Tool operation');
    expect(fs.readFileSync(saved.sourcePath, 'utf8')).toBe(saved.content);
  });

  it('projects a real skill-directory read failure through overview without claiming an empty catalog', () => {
    // An existing non-directory passes existsSync but makes the real readdirSync fail.
    const builtinRoot = path.join(userData, 'unreadable-builtin');
    fs.mkdirSync(builtinRoot, { recursive: true });
    fs.writeFileSync(path.join(builtinRoot, 'skills'), 'Not a directory');
    vi.spyOn(appPathService, 'getBuiltinAgentRuntimeRoot').mockReturnValue(builtinRoot);
    const overview = service.overview();
    expect(overview.skillSelection.status).toBe('error');
    expect(overview.skillSelection.options).toEqual([]);
    if (overview.skillSelection.status !== 'error') throw new Error('Expected skill catalog read failure');
    expect(overview.skillSelection.error.code).toBe('SKILL_CATALOG_READ_FAILED');
    expect(overview.skillSelection.error.message).toContain('ENOTDIR');
    expect(overview.skillSelection.error.message).toContain('skills');
    expect(overview.diagnostics).toContain(`skill/catalog: ${overview.skillSelection.error.message}`);
    expect(() => agentRuntimeConfigService.listSkills()).toThrow('ENOTDIR');
  });
  it('includes builtin selection metadata separately from editable scoped documents', () => {
    const overview = service.overview();
    expect(overview.skillSelection.status).toBe('ready');
    expect(overview.skillSelection.options.some((skill) => skill.scope === 'builtin')).toBe(true);
    expect(overview.resources.every((resource) => resource.scope === 'user' || resource.scope === 'project')).toBe(
      true,
    );
  });

  it('preserves selection failure as a discriminated result and overview diagnostic', () => {
    vi.spyOn(agentRuntimeConfigService, 'listSkillMetadata').mockImplementation(() => {
      throw new Error('Unreadable skill');
    });
    const overview = service.overview();
    expect(overview.skillSelection).toEqual({
      status: 'error',
      options: [],
      error: { code: 'SKILL_CATALOG_READ_FAILED', message: 'Unreadable skill' },
    });
    expect(overview.diagnostics).toContain('skill/catalog: Unreadable skill');
  });
  it('rejects malformed Skill frontmatter without overwriting the saved instructions', () => {
    const request = {
      kind: 'skill' as const,
      scope: 'user' as const,
      id: 'validation-test',
      content: 'Plain Markdown instructions.',
    };
    const saved = service.upsert(request);
    const invalid = { ...request, content: '---\nname: [\n---\nInvalid draft.' };
    expect(service.validate(invalid).length).toBeGreaterThan(0);
    expect(() => service.upsert(invalid)).toThrow();
    expect(fs.readFileSync(saved.sourcePath, 'utf8')).toBe('Plain Markdown instructions.\n');
    expect(
      service.validate({ ...request, content: '---\nname: validation-test\nallowed-tools: []\n---\nValid.' }),
    ).toEqual([]);
  });

  it('writes user and project resources to canonical isolated paths with provenance status', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-runtime-project-'));
    try {
      service.upsert({
        kind: 'agent',
        scope: 'user',
        id: 'ask',
        content: '---\nname: Ask\nenabled: true\n---\n\nUser.',
      });
      service.upsert({
        kind: 'agent',
        scope: 'project',
        projectRoot: project,
        id: 'ask',
        content: '---\nname: Project Ask\nenabled: true\n---\n\nProject.',
      });
      const agents = service.list(project).filter((item) => item.kind === 'agent' && item.id === 'ask');
      expect(agents.find((item) => item.scope === 'user')?.effectiveStatus).toBe('overridden');
      expect(agents.find((item) => item.scope === 'project')?.sourcePath).toContain(
        `${path.sep}.gpu-agent${path.sep}agents${path.sep}`,
      );
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  it('keeps the file-derived id when an imported document declares an id that is not a name', () => {
    const source = path.join(userData, 'docs.mcp.json');
    fs.writeFileSync(
      source,
      JSON.stringify({ id: 42, name: 'Docs', description: '', transport: 'stdio', command: 'docs' }),
    );
    expect(service.importFromFile({ kind: 'mcp', scope: 'user', filePath: source }).id).toBe('docs.mcp');
  });

  it('rejects project policy attempts to loosen user limits', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-runtime-policy-'));
    try {
      service.upsert({
        kind: 'policy',
        scope: 'user',
        id: 'safe',
        content: 'approval: mutation\nlimits:\n  maxTurns: 10',
      });
      expect(
        service.validate({
          kind: 'policy',
          scope: 'project',
          projectRoot: project,
          id: 'safe',
          content: 'approval: none\nlimits:\n  maxTurns: 20',
        }),
      ).toEqual(expect.arrayContaining([expect.stringContaining('cannot lower approval')]));
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  it('aggregates resource and untrusted project-hook diagnostics into overview', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-runtime-diagnostics-'));
    const trustPath = path.join(userData, 'hook-trust.json');
    const hooks = new HookEngine(trustPath);
    const hookService = new ScopedRuntimeService(hooks);
    try {
      const invalidPolicyPath = path.join(home, 'policies', 'broken.policy.yml');
      fs.mkdirSync(path.dirname(invalidPolicyPath), { recursive: true });
      fs.writeFileSync(invalidPolicyPath, '\n', 'utf8');
      hookService.upsert({
        kind: 'hook',
        scope: 'project',
        projectRoot: project,
        id: 'untrusted',
        content:
          'id: untrusted\nenabled: true\nevent: tool.before-call\ncommand: node\nargs: []\ntimeoutMs: 1000\nfailurePolicy: warn',
      });
      const overview = hookService.overview(project);
      expect(overview.mcpServers).toEqual([]);
      expect(overview.diagnostics.some((entry) => entry.startsWith('policy/user/broken:'))).toBe(true);
      expect(overview.diagnostics).toEqual(
        expect.arrayContaining(['hook/project/untrusted: project hook is not trusted']),
      );
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  it('revokes project hook trust when the hook resource is deleted', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-runtime-hook-'));
    const trustPath = path.join(userData, 'hook-trust.json');
    const hooks = new HookEngine(trustPath);
    const hookService = new ScopedRuntimeService(hooks);
    try {
      hookService.upsert({
        kind: 'hook',
        scope: 'project',
        projectRoot: project,
        id: 'verify',
        content:
          'id: verify\nenabled: true\nevent: tool.before-call\ncommand: node\nargs: []\ntimeoutMs: 1000\nfailurePolicy: warn',
      });
      hooks.load(path.join(home, '.gpu-agent', 'hooks'), project);
      hooks.trustProjectHook(project, 'verify');
      hookService.delete('hook', 'project', 'verify', project);
      expect(JSON.parse(fs.readFileSync(trustPath, 'utf8'))).toEqual({ records: {} });
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
});
