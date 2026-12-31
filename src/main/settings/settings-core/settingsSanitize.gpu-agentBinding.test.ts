import path from 'node:path';
import { expect, it } from 'vitest';
import { DEFAULT_TOOLING } from '@shared/constants/appSettingsDefaults';
import { gpuInstallationFiles } from '../../platform/gpuLayout';
import { createDefaultSettingsFile } from './settingsDefaults';
import { parseSettingsFile } from './settingsFileSchema';
import { sanitizeGpuCliInvokerSettings } from './settingsSanitize';

it('loads old invalid settings visibly but rejects saving them', () => {
  const saved = {
    enabled: true,
    command: 'C:/Tools/gpu.bat',
    argsPrefix: ['--non-interactive'],
    env: {},
    workingDirectory: '',
    noProgressTimeoutMs: 30_000,
  };
  const stored = parseSettingsFile({ ...createDefaultSettingsFile(), tooling: { ...DEFAULT_TOOLING, gpuCli: saved } });
  expect(stored.tooling.gpuCli).toEqual(saved);
  expect(() => sanitizeGpuCliInvokerSettings(saved, saved, true)).toThrow('GPU_BAT_REJECTED');
  const installed = gpuInstallationFiles(path.resolve('/Tools'));
  const valid = { ...saved, command: installed.python, argsPrefix: [installed.entry] };
  expect(sanitizeGpuCliInvokerSettings(valid, saved, true)).toEqual(valid);
});

it.each([
  ['the old fixed timeout field', { timeoutMs: 120_000 }],
  ['a patience under the published minimum', { noProgressTimeoutMs: 1_000 }],
  ['a patience over the published maximum', { noProgressTimeoutMs: 7_200_000 }],
])('rejects a settings file carrying %s', (_name, patch) => {
  const gpuCli = { ...DEFAULT_TOOLING.gpuCli, ...patch };
  if ('timeoutMs' in patch) delete (gpuCli as Partial<typeof gpuCli>).noProgressTimeoutMs;
  expect(() =>
    parseSettingsFile({ ...createDefaultSettingsFile(), tooling: { ...DEFAULT_TOOLING, gpuCli } }),
  ).toThrow();
});

it('saves an in-range patience as given instead of clamping it', () => {
  const current = DEFAULT_TOOLING.gpuCli;
  expect(sanitizeGpuCliInvokerSettings({ ...current, noProgressTimeoutMs: 45_000 }, current).noProgressTimeoutMs).toBe(
    45_000,
  );
  expect(() => sanitizeGpuCliInvokerSettings({ ...current, noProgressTimeoutMs: 600_001.5 }, current)).toThrow(
    'IPC_VALIDATION_ERROR',
  );
  expect(() => sanitizeGpuCliInvokerSettings({ ...current, noProgressTimeoutMs: 10_000 }, current)).toThrow(
    'IPC_VALIDATION_ERROR',
  );
});
