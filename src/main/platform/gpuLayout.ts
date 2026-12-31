/**
 * GPU Tool installation layout per host. Mirrors HOST_LAYOUTS in GPU Tool
 * `gpu_tool/runtime_paths.py`: the runtime directory below the installation
 * root and the bundled Python, native library and binding below it. The
 * installation root is always derived by removing the host layout suffix from
 * the bundled Python path; the CLI entry is `<root>/cli/run_cli.py`.
 */
import os from 'node:os';
import path from 'node:path';
import { AppError } from '@shared/errors/appError';
import { currentHost, type HostDescriptor } from './host';

export interface GpuHostLayout {
  readonly target: 'windows-x64' | 'linux-x64';
  /** Runtime directory below the installation root. */
  readonly runtimeDir: string;
  /** Bundled Python executable below runtimeDir. */
  readonly pythonExecutable: string;
  /** RenderDoc native library below runtimeDir. */
  readonly nativeLibrary: string;
  /** RenderDoc Python binding below runtimeDir. */
  readonly bindingModule: string;
  /** Windows path syntax, compared case-insensitively. */
  readonly windowsPaths: boolean;
}

export const GPU_HOST_LAYOUTS: Readonly<Record<GpuHostLayout['target'], GpuHostLayout>> = Object.freeze({
  'windows-x64': Object.freeze({
    target: 'windows-x64',
    runtimeDir: 'binaries/windows/x64',
    pythonExecutable: 'python/python.exe',
    nativeLibrary: 'renderdoc.dll',
    bindingModule: 'pymodules/renderdoc.pyd',
    windowsPaths: true,
  }),
  'linux-x64': Object.freeze({
    target: 'linux-x64',
    runtimeDir: 'binaries/linux/x64',
    pythonExecutable: 'python/bin/python3.14',
    nativeLibrary: 'lib/librenderdoc.so',
    bindingModule: 'pymodules/renderdoc.so',
    windowsPaths: false,
  }),
});

export const GPU_CLI_ENTRY = 'cli/run_cli.py';

export function gpuHostLayout(host: HostDescriptor = currentHost()): GpuHostLayout {
  const layout = (GPU_HOST_LAYOUTS as Readonly<Record<string, GpuHostLayout | undefined>>)[host.target];
  if (!layout) {
    throw new AppError(
      'GPU_HOST_UNSUPPORTED',
      `GPU Tool has no runtime layout for host ${host.target}; supported: ${Object.keys(GPU_HOST_LAYOUTS).join(', ')}.`,
    );
  }
  return layout;
}

function pathApi(layout: GpuHostLayout): path.PlatformPath {
  return layout.windowsPaths ? path.win32 : path.posix;
}

/** Absolute path in `/` form for the layout's host syntax, or null when not a usable absolute path. */
export function normalizeGpuPath(value: string, layout: GpuHostLayout): string | null {
  const text = value.trim();
  if (!text || text.includes('"') || text.includes(String.fromCharCode(0))) return null;
  if (!pathApi(layout).isAbsolute(text)) return null;
  return layout.windowsPaths ? path.win32.normalize(text).replace(/\\/g, '/') : path.posix.normalize(text);
}

/** Comparison key of a normalized path: case-insensitive only for Windows layouts. */
export function gpuPathKey(normalized: string, layout: GpuHostLayout): string {
  return layout.windowsPaths ? normalized.toLowerCase() : normalized;
}

/** `relative` below a normalized `root`, in normalized `/` form. */
export function gpuLayoutPath(root: string, relative: string, layout: GpuHostLayout): string {
  const joined = pathApi(layout).join(root, relative);
  return layout.windowsPaths ? joined.replace(/\\/g, '/') : joined;
}

/** Installation root of the layout's bundled Python, or null when `command` is not that path. */
export function gpuRootFromPython(command: string, layout: GpuHostLayout): string | null {
  const normalized = normalizeGpuPath(command, layout);
  const suffix = `/${layout.runtimeDir}/${layout.pythonExecutable}`;
  if (!normalized || !gpuPathKey(normalized, layout).endsWith(gpuPathKey(suffix, layout))) return null;
  const root = normalized.slice(0, -suffix.length);
  if (!root) return '/';
  return layout.windowsPaths && /^[a-z]:$/i.test(root) ? `${root}/` : root;
}

/** Host-native paths of an installation's runtime directory, bundled Python and CLI entry. */
export function gpuInstallationFiles(root: string, layout: GpuHostLayout = gpuHostLayout()) {
  const api = pathApi(layout);
  const runtimeDir = api.join(root, ...layout.runtimeDir.split('/'));
  return {
    runtimeDir,
    python: api.join(runtimeDir, ...layout.pythonExecutable.split('/')),
    nativeLibrary: api.join(runtimeDir, ...layout.nativeLibrary.split('/')),
    bindingModule: api.join(runtimeDir, ...layout.bindingModule.split('/')),
    entry: api.join(root, ...GPU_CLI_ENTRY.split('/')),
  };
}

/** Installer default roots checked by detection; GPU Tool ships an installer only for Windows. */
export function gpuDefaultInstallationRoots(host: HostDescriptor = currentHost()): string[] {
  if (!host.isWindows) return [];
  const localAppData = process.env.LOCALAPPDATA || path.win32.join(os.homedir(), 'AppData', 'Local');
  return [path.win32.join(localAppData, 'Programs', 'gpu-tool')];
}
