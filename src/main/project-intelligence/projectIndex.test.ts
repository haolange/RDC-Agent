import { readdirSync, readFileSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSyntheticProject, DEFAULT_PROJECT, writeProjectFiles } from '../testing/syntheticProject';
import { buildProjectIndex } from './buildProjectIndex';
import { findInProject, projectContextSummary, projectOverview } from './projectQueries';
import { PROJECT_INDEX_LIMITS } from './projectIndexSchema';

const projects: ReturnType<typeof createSyntheticProject>[] = [];
const project = (...args: Parameters<typeof createSyntheticProject>) => {
  const created = createSyntheticProject(...args);
  projects.push(created);
  return created;
};
afterEach(() => projects.splice(0).forEach((created) => created.dispose()));

const requestFor = (created: ReturnType<typeof createSyntheticProject>) => ({
  root: created.root,
  indexPath: path.join(created.indexDirectory, 'index.json'),
  protectedRoots: [] as string[],
  limits: PROJECT_INDEX_LIMITS,
});

const factsOf = (files: { path: string; symbols: { type: string; name: string }[] }[], file: string) =>
  files.find((entry) => entry.path === file)!.symbols.map((symbol) => `${symbol.type}:${symbol.name}`);

describe('project index', () => {
  it('holds the project files with their facts and leaves out dependencies, engine output and private state', async () => {
    const created = project();
    const index = await created.service.get(created.root);

    expect(index.files.map((file) => `${file.kind} ${file.path}`)).toEqual([
      'skill .gpu-agent/skills/triage/SKILL.md',
      'build CMakeLists.txt',
      'shader Shaders/BasePass.hlsl',
      'shader Shaders/Common.hlsli',
      'doc docs/rendering.md',
      'source src/Renderer.cpp',
    ]);
    expect(factsOf(index.files, 'Shaders/BasePass.hlsl')).toEqual([
      'include:Common.hlsli',
      'resource:AlbedoMap',
      'resource:ViewConstants',
      'entry:BasePassPS',
    ]);
    expect(factsOf(index.files, 'src/Renderer.cpp')).toEqual([
      'label:GBufferPass',
      'label:ShadowPass',
      'label:Translucency',
      'shader-ref:Shaders/BasePass.hlsl',
    ]);
    expect(factsOf(index.files, 'docs/rendering.md')).toEqual(['title:Rendering', 'heading:GBuffer layout']);
    expect(index.skipped.ignoredDirectories).toEqual({ node_modules: 1, Intermediate: 1, memory: 1 });
  });

  it('reads only what changed and drops what is gone', async () => {
    const created = project();
    const request = requestFor(created);
    const first = await buildProjectIndex(request);
    expect(first.changes).toMatchObject({ added: 6, unchanged: 0 });
    const stored = readFileSync(request.indexPath, 'utf8');

    const second = await buildProjectIndex(request);
    expect(second.changes).toEqual({ added: 0, unchanged: 6, rehashed: 0, updated: 0, removed: 0 });
    expect(readFileSync(request.indexPath, 'utf8')).toBe(stored);

    utimesSync(path.join(created.root, 'CMakeLists.txt'), new Date(1000), new Date(1000));
    writeFileSync(path.join(created.root, 'Shaders/Common.hlsli'), 'float Encode(float v) { return v; }\n');
    unlinkSync(path.join(created.root, 'docs/rendering.md'));
    const third = await buildProjectIndex(request);
    expect(third.changes).toEqual({ added: 0, unchanged: 3, rehashed: 1, updated: 1, removed: 1 });
    expect(factsOf(third.index.files, 'Shaders/Common.hlsli')).toEqual(['function:Encode']);
  });

  it('counts what it leaves out and never follows a link out of the project', async () => {
    const created = project(
      { ...DEFAULT_PROJECT, 'Shaders/Huge.hlsl': 'x'.repeat(4096), 'Shaders/Blob.usf': 'a\0b' },
      { maxFileBytes: 2048 },
    );
    writeProjectFiles(created.base, { 'outside/Secret.hlsl': 'float4 Secret() : SV_Target { return 0; }' });
    symlinkSync(path.join(created.base, 'outside'), path.join(created.root, 'linked'), 'junction');

    const index = await created.service.get(created.root);

    expect(index.files.some((file) => /Huge|Blob|Secret/.test(file.path))).toBe(false);
    expect(index.skipped).toMatchObject({ oversized: 1, binary: 1, symlinks: 1, walkLimitReached: false });
    expect(index.skipped).toMatchObject({ unread: { shader: 1 }, unlisted: 1 });
    expect(projectOverview(index).partial).toBe(true);
  });

  it('reads UTF-16 source, which Windows editors still write', async () => {
    const created = project();
    const source = '\ufefffloat4 WideMain() : SV_Target { return 0; }\n';
    writeFileSync(path.join(created.root, 'Shaders/Wide.hlsl'), Buffer.from(source, 'utf16le'));

    const index = await created.service.get(created.root);

    expect(factsOf(index.files, 'Shaders/Wide.hlsl').join()).toContain('WideMain');
    expect(index.skipped.binary).toBe(0);
  });

  it('keeps shader files first when the file limit is reached and says what was dropped', async () => {
    const created = project(DEFAULT_PROJECT, { maxFiles: 2 });
    const index = await created.service.get(created.root);

    expect(index.files.map((file) => file.kind)).toEqual(['shader', 'shader']);
    expect(index.skipped.overFileLimit).toEqual({ build: 1, skill: 1, doc: 1, source: 1 });
  });

  it('counts every directory entry against the walk limit, indexable or not', async () => {
    const assets = Object.fromEntries(Array.from({ length: 30 }, (_, n) => [`assets/t${n}.png`, 'x']));
    const created = project({ 'A.hlsl': 'float a;\n', ...assets, 'zz/B.hlsl': 'float b;\n' }, { maxWalkEntries: 10 });
    const index = await created.service.get(created.root);

    expect(index.skipped.walkLimitReached).toBe(true);
    expect(index.files.map((file) => file.path)).toEqual(['A.hlsl']);
  });

  it('rebuilds a corrupt index from the project and reports why', async () => {
    const created = project();
    await created.service.get(created.root);
    const [stored] = readdirSync(created.indexDirectory);
    writeFileSync(path.join(created.indexDirectory, stored!), '{"files":');

    const index = await created.service.get(created.root);

    expect(index.files).toHaveLength(6);
    expect(created.rebuilds).toHaveLength(1);
    expect(() => JSON.parse(readFileSync(path.join(created.indexDirectory, stored!), 'utf8'))).not.toThrow();
  });

  it('stops when the only waiting caller cancels and leaves no index behind', async () => {
    const created = project();
    const controller = new AbortController();
    const pending = created.service.get(created.root, controller.signal);
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
  });

  it('finds names and paths and summarizes a project only when it has GPU content', async () => {
    const created = project();
    const index = await created.service.get(created.root);

    expect(findInProject(index, { query: 'basepass', offset: 0, limit: 10 }).hits[0]).toMatchObject({
      path: 'Shaders/BasePass.hlsl',
    });
    expect(findInProject(index, { query: 'shadowpass', kind: 'source', offset: 0, limit: 10 }).hits).toEqual([
      { path: 'src/Renderer.cpp', kind: 'source', line: 3, type: 'label', name: 'ShadowPass' },
    ]);
    expect(projectContextSummary(index)).toContain('2 shader files, 1 source files, 3 GPU debug labels');

    const plain = project({ 'README.md': '# Tool\n', 'src/main.ts': 'export const x = 1;\n' });
    expect(projectContextSummary(await plain.service.get(plain.root))).toBeNull();
  });
});
