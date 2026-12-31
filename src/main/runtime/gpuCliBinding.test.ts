import { describe, expect, it } from 'vitest';
import { GPU_HOST_LAYOUTS } from '../platform/gpuLayout';
import { assertGpuCliBinding } from './gpuCliBinding';

const windows = GPU_HOST_LAYOUTS['windows-x64'];
const linux = GPU_HOST_LAYOUTS['linux-x64'];
const cli = {
  enabled: true,
  command: 'C:\\Tools space\\binaries\\windows\\x64\\python\\python.exe',
  argsPrefix: ['C:\\Tools space\\cli\\run_cli.py'],
  workingDirectory: '',
  env: {},
  noProgressTimeoutMs: 30_000,
};
it('accepts one same-installation entry with spaces and relative entry', () => {
  expect(assertGpuCliBinding(cli, windows)).toBe('C:/Tools space');
  expect(() => assertGpuCliBinding({ ...cli, argsPrefix: ['cli/run_cli.py'] }, windows)).not.toThrow();
  expect(() => assertGpuCliBinding({ ...cli, command: cli.command.toUpperCase() }, windows)).not.toThrow();
});
it.each(['gpu', 'C:\\Tools\\gpu-tool.exe', 'C:\\Tools\\bin\\gpu-tool.cmd', 'python.exe', 'C:\\Python\\python.exe'])(
  'rejects %s',
  (command) => {
    expect(() => assertGpuCliBinding({ ...cli, command }, windows)).toThrow('GPU_BINDING_INVALID');
  },
);
it.each(['C:\\Tools\\gpu.bat', 'gpu.bat'])('rejects bat with a stable token', (command) => {
  expect(() => assertGpuCliBinding({ ...cli, command }, windows)).toThrow('GPU_BAT_REJECTED');
});
it('rejects redirection, missing prefix and another installation', () => {
  for (const patch of [
    { argsPrefix: [] },
    { argsPrefix: ['C:\\other\\cli\\run_cli.py'] },
    { env: { PYTHONPATH: 'C:\\other' } },
    { argsPrefix: ['-File', 'C:\\Tools\\scripts\\gpu_bat_launcher.ps1'] },
  ]) {
    expect(() => assertGpuCliBinding({ ...cli, ...patch }, windows)).toThrow();
  }
});

describe('Linux host layout', () => {
  const binding = {
    ...cli,
    command: '/opt/gpu-tool/binaries/linux/x64/python/bin/python3.14',
    argsPrefix: ['/opt/gpu-tool/cli/run_cli.py'],
  };
  it('derives the root from the Linux layout suffix and compares case-sensitively', () => {
    expect(assertGpuCliBinding(binding, linux)).toBe('/opt/gpu-tool');
    expect(() => assertGpuCliBinding({ ...binding, argsPrefix: ['/opt/GPU-tool/cli/run_cli.py'] }, linux)).toThrow(
      'same installation',
    );
  });
  it('rejects the other host layout', () => {
    expect(() => assertGpuCliBinding(cli, linux)).toThrow('binaries/linux/x64/python/bin/python3.14');
    expect(() => assertGpuCliBinding(binding, windows)).toThrow('binaries/windows/x64/python/python.exe');
  });
});
