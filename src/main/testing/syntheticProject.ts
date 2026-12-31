/** A small workspace with shaders, GPU labels, documents and build files, plus the index service that reads it. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildProjectIndex } from '../project-intelligence/buildProjectIndex';
import { PROJECT_INDEX_LIMITS, type ProjectIndexLimits } from '../project-intelligence/projectIndexSchema';
import { ProjectIndexService } from '../project-intelligence/ProjectIndexService';

export const BASE_PASS_HLSL = [
  '#include "Common.hlsli"',
  '// Texture2D NotAResource;',
  'Texture2D<float4> AlbedoMap : register(t0);',
  'cbuffer ViewConstants : register(b0) { float4x4 ViewProj; };',
  '[shader("pixel")]',
  'float4 BasePassPS(float2 uv : TEXCOORD0) : SV_Target',
  '{',
  '  return AlbedoMap.Sample(Sampler, uv);',
  '}',
].join('\n');

export const RENDERER_CPP = [
  'void Renderer::Draw(VkCommandBuffer cmd) {',
  '  VkDebugUtilsLabelEXT label{}; label.pLabelName = "GBufferPass";',
  '  PIXBeginEvent(cmd, 0, L"ShadowPass");',
  '  SCOPED_DRAW_EVENT(RHICmdList, Translucency);',
  '  Load("Shaders/BasePass.hlsl");',
  '}',
].join('\n');

export const DEFAULT_PROJECT: Readonly<Record<string, string>> = {
  'Shaders/BasePass.hlsl': BASE_PASS_HLSL,
  'Shaders/Common.hlsli': 'float3 Decode(float3 v) { return v; }\n',
  'src/Renderer.cpp': RENDERER_CPP,
  'docs/rendering.md': '# Rendering\n\n## GBuffer layout\n',
  'CMakeLists.txt': 'project(sample)\n',
  '.gpu-agent/skills/triage/SKILL.md': '---\nname: triage\n---\n\n## Steps\n',
  '.gpu-agent/memory/notes.md': '# Private\n',
  'node_modules/pkg/index.js': 'module.exports = 1;\n',
  'Intermediate/Generated.hlsl': 'float4 main() : SV_Target { return 0; }\n',
};

export function writeProjectFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
}

export function createSyntheticProject(
  files: Readonly<Record<string, string>> = DEFAULT_PROJECT,
  limits: Partial<ProjectIndexLimits> = {},
) {
  const base = mkdtempSync(path.join(tmpdir(), 'gpu-project-index-'));
  const root = path.join(base, 'project');
  const indexDirectory = path.join(base, 'state');
  mkdirSync(root);
  writeProjectFiles(root, files);
  const rebuilds: string[] = [];
  let clock = 0;
  const service = new ProjectIndexService({
    indexDirectory: () => indexDirectory,
    protectedRoots: () => [],
    reportRebuild: (_indexPath, reason) => rebuilds.push(reason),
    build: buildProjectIndex,
    limits: { ...PROJECT_INDEX_LIMITS, ...limits },
    // Every request is older than the freshness window, so each one looks at the tree again.
    now: () => (clock += 60_000),
  });
  return {
    base,
    root,
    indexDirectory,
    service,
    rebuilds,
    dispose: () => rmSync(base, { recursive: true, force: true }),
  };
}
