import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeHost } from './host';
import {
  GPU_HOST_LAYOUTS,
  gpuDefaultInstallationRoots,
  gpuHostLayout,
  gpuInstallationFiles,
  gpuRootFromPython,
} from './gpuLayout';

const windows = GPU_HOST_LAYOUTS['windows-x64'];
const linux = GPU_HOST_LAYOUTS['linux-x64'];

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GPU Tool host layouts', () => {
  it('selects the layout by host target and refuses hosts GPU Tool does not ship', () => {
    expect(gpuHostLayout(describeHost('win32', 'x64'))).toBe(windows);
    expect(gpuHostLayout(describeHost('linux', 'x64'))).toBe(linux);
    expect(() => gpuHostLayout(describeHost('linux', 'arm64'))).toThrow(/GPU_HOST_UNSUPPORTED.*linux-arm64/);
  });

  it('derives the root by removing the layout suffix, folding case only on Windows', () => {
    expect(gpuRootFromPython('C:\\Tools\\GPU\\Binaries\\Windows\\x64\\Python\\Python.exe', windows)).toBe(
      'C:/Tools/GPU',
    );
    expect(gpuRootFromPython('D:\\binaries\\windows\\x64\\python\\python.exe', windows)).toBe('D:/');
    expect(gpuRootFromPython('/opt/gpu-tool/binaries/linux/x64/python/bin/python3.14', linux)).toBe('/opt/gpu-tool');
    expect(gpuRootFromPython('/opt/gpu-tool/binaries/linux/x64/python/bin/python3', linux)).toBeNull();
    expect(gpuRootFromPython('/opt/gpu-tool/Binaries/linux/x64/python/bin/python3.14', linux)).toBeNull();
    expect(gpuRootFromPython('relative/binaries/linux/x64/python/bin/python3.14', linux)).toBeNull();
  });

  it('places the bundled Python, native library and CLI entry per layout', () => {
    expect(gpuInstallationFiles('/opt/gpu-tool', linux)).toEqual({
      runtimeDir: '/opt/gpu-tool/binaries/linux/x64',
      python: '/opt/gpu-tool/binaries/linux/x64/python/bin/python3.14',
      nativeLibrary: '/opt/gpu-tool/binaries/linux/x64/lib/librenderdoc.so',
      bindingModule: '/opt/gpu-tool/binaries/linux/x64/pymodules/renderdoc.so',
      entry: '/opt/gpu-tool/cli/run_cli.py',
    });
    expect(gpuInstallationFiles('C:\\Tools', windows).python).toBe(
      'C:\\Tools\\binaries\\windows\\x64\\python\\python.exe',
    );
  });

  it('only probes the installer default on Windows', () => {
    vi.stubEnv('LOCALAPPDATA', 'C:\\Users\\qa\\AppData\\Local');
    expect(gpuDefaultInstallationRoots(describeHost('win32', 'x64'))).toEqual([
      'C:\\Users\\qa\\AppData\\Local\\Programs\\gpu-tool',
    ]);
    expect(gpuDefaultInstallationRoots(describeHost('linux', 'x64'))).toEqual([]);
  });
});
