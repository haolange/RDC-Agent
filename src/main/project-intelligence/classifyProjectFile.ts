/** Which files of a project the index holds, and as what. */

import type { ProjectFileKind } from './projectIndexSchema';

const SHADER_EXTENSIONS =
  'hlsl hlsli fx fxh glsl glslh vert frag comp geom tesc tese mesh task rgen rchit rahit rmiss rint rcall metal usf ush shader cginc compute hlslinc slang wgsl'.split(
    ' ',
  );
const SOURCE_EXTENSIONS = 'c cc cpp cxx h hh hpp hxx inl m mm cs java kt rs swift go ts js lua py'.split(' ');
const DOC_EXTENSIONS = 'md mdx rst adoc'.split(' ');

export const SHADER_EXTENSION_PATTERN = SHADER_EXTENSIONS.join('|');

const extensions = new Map<string, ProjectFileKind>([
  ...SHADER_EXTENSIONS.map((extension) => [extension, 'shader'] as const),
  ...SOURCE_EXTENSIONS.map((extension) => [extension, 'source'] as const),
  ...DOC_EXTENSIONS.map((extension) => [extension, 'doc'] as const),
]);

/** Build entry points by file name, each with the build system it belongs to. */
const BUILD_FILES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^CMakeLists\.txt$|\.cmake$/i, 'cmake'],
  [/^(GNUmakefile|Makefile)$|\.mk$/, 'make'],
  [/\.(sln|vcxproj|csproj)$/i, 'msbuild'],
  [/\.(uproject|uplugin)$|\.(Build|Target)\.cs$/i, 'unreal'],
  [/^ProjectVersion\.txt$/, 'unity'],
  [/^(settings|build)\.gradle(\.kts)?$/, 'gradle'],
  [/^meson\.build$/, 'meson'],
  [/^(BUILD|WORKSPACE|MODULE)\.bazel$/, 'bazel'],
  [/^premake\d?\.lua$/, 'premake'],
  [/^SConstruct$/, 'scons'],
  [/^Cargo\.toml$/, 'cargo'],
  [/^package\.json$/, 'node'],
];

export const buildSystemOf = (fileName: string): string | null =>
  BUILD_FILES.find(([pattern]) => pattern.test(fileName))?.[1] ?? null;

/** The kind of a file at a project-relative path, or null when the index does not hold such files. */
export function classifyProjectFile(relativePath: string): ProjectFileKind | null {
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1);
  if (relativePath.startsWith('.gpu-agent/skills/')) return name.toLowerCase().endsWith('.md') ? 'skill' : null;
  if (buildSystemOf(name)) return 'build';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? (extensions.get(name.slice(dot + 1).toLowerCase()) ?? null) : null;
}
