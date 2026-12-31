import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { TOOL_ACCESS } from '@shared/constants/toolAccess';
import { applyProjectContextFact } from '../../prompt/ProjectContextFact';
import { createSyntheticProject } from '../../../testing/syntheticProject';
import { createProjectMapTool } from './ProjectMapTool';
import type { PromptPlan } from '@shared/types/gpuRuntime';

const project = createSyntheticProject();
const plain = createSyntheticProject({ 'src/main.ts': 'export const x = 1;\n' });
afterAll(() => {
  project.dispose();
  plain.dispose();
});

const context = { workspaceRoot: project.root, projectRootPath: project.root, projectId: null, sessionId: 's' };
const call = (args: Record<string, unknown>, projectRootPath: string | null = project.root) =>
  createProjectMapTool(project.service).execute('call', args, undefined, undefined, { ...context, projectRootPath });
const text = (result: Awaited<ReturnType<typeof call>>) =>
  result.content.map((block) => (block.type === 'text' ? block.text : '')).join('');

const emptyPlan = {
  segments: [],
  systemPrompt: '',
  totalTokenEstimate: 0,
  stablePrefix: { volatileSegmentIds: [] },
} as unknown as PromptPlan;

describe('project_map', () => {
  it('answers each action in text and as structured data', async () => {
    const overview = await call({ action: 'overview' });
    expect(text(overview)).toContain('2 shader');
    expect(overview.structuredData).toMatchObject({ counts: { shader: 2, build: 1 } });

    const found = await call({ action: 'find', query: 'gbuffer', limit: 1 });
    expect(found.structuredData).toMatchObject({ total: 2, nextOffset: 1 });

    const located = await call({
      action: 'locate',
      debugFiles: ['BasePass.hlsl'],
      shaderFingerprint: 'abc',
    });
    expect(located.structuredData).toMatchObject({
      certainty: 'derived',
      candidates: [{ path: 'Shaders/BasePass.hlsl' }],
    });
    expect(text(located)).toContain('compiled bytecode');
  });

  it('takes the empty lists of a stripped shader as facts that point nowhere', async () => {
    const stripped = await call({ action: 'locate', debugFiles: [], sourceTexts: [], resourceNames: [] });
    expect(stripped.structuredData).toMatchObject({ certainty: 'unresolved', candidates: [] });
    expect(text(stripped)).toContain('every identifier in the request is empty');
  });

  it('says in every answer over a partial index what it is missing', async () => {
    const cut = createSyntheticProject(undefined, { maxFiles: 2 });
    const tool = createProjectMapTool(cut.service);
    for (const args of [
      { action: 'overview' },
      { action: 'find', query: 'gbuffer' },
      { action: 'locate', passNames: ['ShadowPass'] },
    ]) {
      const result = await tool.execute('call', args, undefined, undefined, { ...context, projectRootPath: cut.root });
      expect(text(result), args.action).toContain('partial index: ');
      expect(text(result), args.action).toContain('1 source file(s) over the file limit');
      expect(result.structuredData, args.action).toMatchObject({ partial: true });
    }
    cut.dispose();
  });

  it('rejects unknown arguments, an empty locate and a turn without a project', async () => {
    expect(await call({ action: 'find' })).toMatchObject({ isError: true });
    expect(await call({ action: 'overview', path: '..' })).toMatchObject({ isError: true });
    expect(await call({ action: 'locate' })).toMatchObject({ details: { code: 'TOOL_ARGUMENTS_INVALID' } });
    expect(await call({ action: 'overview' }, null)).toMatchObject({
      details: { code: 'AGENT_PROJECT_ROOT_REQUIRED' },
    });
  });

  it('is observe access and granted to General, the Missions and Executor', () => {
    const agents = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../../../resources/agent-runtime/agents',
    );
    expect(TOOL_ACCESS.project_map).toBe('observe');
    for (const agent of ['general', 'debugger', 'analyzer', 'optimizer', 'executor']) {
      const tools = /^tools: \[(.*)\]$/m.exec(readFileSync(path.join(agents, `${agent}.agent.md`), 'utf8'))![1]!;
      expect(tools.split(', '), agent).toContain('project_map');
    }
  });

  it('adds the project summary to a Mission or General turn only when there is GPU content to locate', async () => {
    const turn = { agentId: 'debugger', projectRootPath: project.root };
    const added = await applyProjectContextFact(emptyPlan, turn, ['project_map'], project.service);
    expect(added.segments.map((segment) => segment.id)).toEqual(['runtime:project-index']);
    expect(added.systemPrompt).toContain('project_map');
    expect(added.systemPrompt.length).toBeLessThan(700);

    const absent = [
      applyProjectContextFact(emptyPlan, turn, ['read_file'], project.service),
      applyProjectContextFact(emptyPlan, { ...turn, agentId: 'executor' }, ['project_map'], project.service),
      applyProjectContextFact(emptyPlan, { ...turn, subagentDepth: 1 }, ['project_map'], project.service),
      applyProjectContextFact(emptyPlan, { ...turn, projectRootPath: null }, ['project_map'], project.service),
      applyProjectContextFact(emptyPlan, { ...turn, projectRootPath: plain.root }, ['project_map'], plain.service),
    ];
    for (const plan of await Promise.all(absent)) expect(plan).toBe(emptyPlan);
  });
});
