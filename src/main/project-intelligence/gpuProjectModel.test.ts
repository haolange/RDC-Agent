import { symlinkSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '../runtime/contentHash';
import { BASE_PASS_HLSL, createSyntheticProject } from '../testing/syntheticProject';
import { locateInProject } from './gpuProjectModel';
import type { ProjectIndex } from './projectIndexSchema';

const shader = (entry: string, resource: string) =>
  `Texture2D ${resource};\nfloat4 ${entry}() : SV_Target { return 0; }\n`;

const project = createSyntheticProject({
  'Shaders/BasePass.hlsl': BASE_PASS_HLSL,
  'Shaders/Mobile/Lighting.hlsl': shader('LightPS', 'ShadowAtlas'),
  'Shaders/Desktop/Lighting.hlsl': shader('LightPS', 'ShadowArray'),
  'Shaders/CopyA.hlsl': shader('CopyPS', 'Source'),
  'Shaders/CopyB.hlsl': shader('CopyPS', 'Source'),
  'src/Renderer.cpp': 'void f() { PushDebugGroup("Bloom"); }\n',
});
let index: ProjectIndex;
beforeAll(async () => {
  index = await project.service.get(project.root);
});
afterAll(() => project.dispose());

const locate = (query: Parameters<typeof locateInProject>[1]) => {
  const result = locateInProject(index, query);
  return { certainty: result.certainty, paths: result.candidates.map((candidate) => candidate.path), result };
};

describe('GPU project model', () => {
  it('is exact when the embedded source is the file content, and only for one such file', () => {
    expect(locate({ sourceHashes: [sha256Hex(BASE_PASS_HLSL)] })).toMatchObject({
      certainty: 'exact',
      paths: ['Shaders/BasePass.hlsl'],
    });
    const identical = locate({ sourceHashes: [sha256Hex(shader('CopyPS', 'Source'))] });
    expect(identical.certainty).toBe('inferred');
    expect(identical.paths).toEqual(['Shaders/CopyA.hlsl', 'Shaders/CopyB.hlsl']);
  });

  it('compares embedded text without its line endings, byte order mark or final newline', () => {
    const embedded = `\uFEFF${BASE_PASS_HLSL.trimEnd().replaceAll('\n', '\r\n')}\r\n\r\n`;
    expect(locate({ sourceTexts: [embedded] })).toMatchObject({ certainty: 'exact', paths: ['Shaders/BasePass.hlsl'] });
    expect(locate({ sourceTexts: [`${embedded}// edited`] }).certainty).toBe('unresolved');
    expect(locate({ sourceHashes: [sha256Hex(embedded)] }).certainty).toBe('unresolved');
  });

  it('is derived for a debug file name only one file matches, using as much of its path as the capture has', () => {
    expect(locate({ debugFiles: ['D:\\build\\BasePass.hlsl'] })).toMatchObject({ certainty: 'derived' });
    expect(locate({ debugFiles: ['/repo/Shaders/Mobile/Lighting.hlsl'] })).toMatchObject({
      certainty: 'derived',
      paths: ['Shaders/Mobile/Lighting.hlsl', 'Shaders/Desktop/Lighting.hlsl'],
    });
    const tied = locate({ debugFiles: ['Lighting.hlsl'] });
    expect(tied.certainty).toBe('inferred');
    expect(tied.result.candidates.every((candidate) => candidate.certainty === 'inferred')).toBe(true);
  });

  it('is derived for an entry point with resource names that one file has, and inferred for either alone', () => {
    const both = locate({ entryPoint: 'LightPS', resourceNames: ['ShadowArray'] });
    expect(both.certainty).toBe('derived');
    expect(both.paths[0]).toBe('Shaders/Desktop/Lighting.hlsl');
    expect(both.result.candidates[0]!.line).toBe(2);
    expect(locate({ entryPoint: 'BasePassPS' }).certainty).toBe('inferred');
    expect(locate({ entryPoint: 'CopyPS', resourceNames: ['Source'] }).certainty).toBe('inferred');
  });

  it('infers pass names from debug labels and returns no guess when nothing matches', () => {
    expect(locate({ passNames: ['bloom'] })).toMatchObject({ certainty: 'inferred', paths: ['src/Renderer.cpp'] });
    expect(locate({ entryPoint: 'Missing', debugFiles: ['Nothing.hlsl'] })).toMatchObject({
      certainty: 'unresolved',
      paths: [],
    });
  });

  it('does not claim a unique match when shader files were left out of the index', () => {
    const cut = { ...index, skipped: { ...index.skipped, overFileLimit: { shader: 3 } } };
    const result = locateInProject(cut, { debugFiles: ['BasePass.hlsl'] });

    expect(result.certainty).toBe('inferred');
    expect(result.notes).toHaveLength(1);
  });

  it.each(['over the size limit', 'a symlink'])('does not derive a match when another shader is %s', async (reason) => {
    const big = reason === 'over the size limit';
    const created = createSyntheticProject(
      {
        'Shaders/Small/Tone.hlsl': shader('TonePS', 'Exposure'),
        ...(big ? { 'Shaders/Big/Tone.hlsl': `${shader('TonePS', 'Exposure')}${'/'.repeat(4096)}` } : {}),
      },
      { maxFileBytes: 2048 },
    );
    if (!big) symlinkSync(path.join(created.base, 'elsewhere.hlsl'), path.join(created.root, 'Shaders/Tone2.hlsl'));
    const partial = await created.service.get(created.root);
    for (const query of [{ debugFiles: ['Tone.hlsl'] }, { entryPoint: 'TonePS', resourceNames: ['Exposure'] }]) {
      const result = locateInProject(partial, query);
      expect(result.certainty).toBe('inferred');
      expect(result.notes.join()).toContain('partial');
    }
    created.dispose();
  });
});
