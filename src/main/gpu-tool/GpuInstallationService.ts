import fs from 'fs';
import path from 'path';
import { AppError } from '@shared/errors/appError';
import { resolvedPathKey, samePath } from '../platform/paths';
import {
  gpuDefaultInstallationRoots,
  gpuHostLayout,
  gpuInstallationFiles,
  gpuRootFromPython,
} from '../platform/gpuLayout';
import { assertGpuCliBinding } from '../runtime/gpuCliBinding';
import type { GpuInstallationCandidate, GpuInstallationRequest } from '@shared/types/gpuInstallation';
import type { GpuCliInvokerSettings } from '@shared/types/settings';

/** Only derives a root from the current binding; never guesses a retired layout. */
export function configuredInstallationRoot(settings: GpuCliInvokerSettings): string | null {
  try {
    return path.resolve(assertGpuCliBinding(settings));
  } catch {
    return null;
  }
}

/** Installation root of a recorded bundled Python path for this host layout. */
export function installationRootOfPython(command: string): string {
  const layout = gpuHostLayout();
  const root = gpuRootFromPython(command, layout);
  if (!root) {
    throw new AppError(
      'GPU_INSTALLATION_INVALID',
      `${command} is not the bundled ${layout.runtimeDir}/${layout.pythonExecutable} of an installation.`,
    );
  }
  return path.resolve(root);
}

export function resolveGpuInstallation(request: GpuInstallationRequest): GpuCliInvokerSettings {
  if (!path.isAbsolute(request.root))
    throw new AppError('GPU_INSTALLATION_INVALID', 'select an absolute installation folder.');
  const root = fs.realpathSync(request.root);
  const { python: command, entry } = gpuInstallationFiles(root);
  for (const file of [command, entry]) {
    if (!fs.statSync(file).isFile() || !samePath(fs.realpathSync(file), file)) {
      throw new AppError('GPU_INSTALLATION_INVALID', 'Python and CLI must be regular files in the same installation.');
    }
  }
  const settings: GpuCliInvokerSettings = {
    enabled: true,
    command,
    argsPrefix: [entry],
    workingDirectory: root,
    noProgressTimeoutMs: request.noProgressTimeoutMs,
    env: { ...request.env },
  };
  assertGpuCliBinding(settings);
  return settings;
}

/** Discovery reads files only. The explicit verification action is the first execution. */
export function detectGpuInstallations(settings: GpuCliInvokerSettings): GpuInstallationCandidate[] {
  const configured = configuredInstallationRoot(settings);
  const candidates: GpuInstallationCandidate[] = [
    ...(configured ? [{ root: configured, source: 'configured' as const }] : []),
    ...gpuDefaultInstallationRoots().map((root) => ({ root, source: 'default' as const })),
  ];
  const seen = new Set<string>();
  return candidates
    .filter(({ root, source }) => {
      const key = resolvedPathKey(root);
      if (seen.has(key)) return false;
      seen.add(key);
      return source === 'configured' || fs.existsSync(root);
    })
    .map((candidate) => {
      try {
        resolveGpuInstallation({
          root: candidate.root,
          noProgressTimeoutMs: settings.noProgressTimeoutMs,
          env: settings.env,
        });
        return candidate;
      } catch (error) {
        return { ...candidate, problem: error instanceof Error ? error.message : String(error) };
      }
    });
}
