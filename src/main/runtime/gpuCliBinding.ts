import { AppError } from '@shared/errors/appError';
import {
  GPU_CLI_ENTRY,
  normalizeGpuPath,
  gpuHostLayout,
  gpuLayoutPath,
  gpuPathKey,
  gpuRootFromPython,
  type GpuHostLayout,
} from '../platform/gpuLayout';
import type { GpuCliInvokerSettings } from '@shared/types/settings';

function resolveBindingPath(value: string, base: string, layout: GpuHostLayout): string | null {
  const absolute = normalizeGpuPath(value, layout);
  if (absolute) return absolute;
  if (!value || value.includes('"') || value.includes(String.fromCharCode(0))) return null;
  const normalizedBase = normalizeGpuPath(base, layout);
  if (!normalizedBase) return null;
  return normalizeGpuPath(`${normalizedBase}/${value}`, layout);
}

/**
 * Structural validation shared by Settings and the native invocation boundary.
 * Returns the installation root (normalized `/` form) derived from the host layout.
 */
export function assertGpuCliBinding(settings: GpuCliInvokerSettings, layout: GpuHostLayout = gpuHostLayout()): string {
  const { command, argsPrefix, env } = settings;
  const parts = [command, ...argsPrefix];
  if (parts.some((value) => /\.bat$/i.test(value.trim()) || /gpu_bat_launcher\.ps1/i.test(value))) {
    throw new AppError('GPU_BAT_REJECTED', 'configure the bundled Python and cli/run_cli.py.');
  }
  const root = gpuRootFromPython(command, layout);
  if (!root) {
    throw new AppError(
      'GPU_BINDING_INVALID',
      `command must be the absolute bundled ${layout.runtimeDir}/${layout.pythonExecutable} path.`,
    );
  }
  const entry = argsPrefix[0] ?? '';
  const resolvedEntry = resolveBindingPath(entry, settings.workingDirectory || root, layout);
  const expectedEntry = gpuPathKey(gpuLayoutPath(root, GPU_CLI_ENTRY, layout), layout);
  if (argsPrefix.length !== 1 || !resolvedEntry || gpuPathKey(resolvedEntry, layout) !== expectedEntry) {
    throw new AppError(
      'GPU_BINDING_INVALID',
      'argsPrefix must contain only cli/run_cli.py from the same installation.',
    );
  }
  for (const [key, value] of Object.entries(env)) {
    const name = key.toUpperCase();
    if (['PYTHONHOME', 'PYTHONPATH'].includes(name) && value.trim()) {
      throw new AppError('GPU_BINDING_INVALID', 'environment must not redirect the bundled Python.');
    }
  }
  return root;
}
