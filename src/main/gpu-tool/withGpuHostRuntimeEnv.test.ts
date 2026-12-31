import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { appPathService } from '../runtime/AppPathService';
import { GPU_INTERMEDIATE_ROOT_ENV, hostGpuIntermediateRoot, withGpuHostRuntimeEnv } from './withGpuHostRuntimeEnv';

const cli = {
  enabled: true,
  command: 'gpu',
  argsPrefix: [],
  workingDirectory: '',
  env: {} as Record<string, string>,
  noProgressTimeoutMs: 30_000,
};

describe('withGpuHostRuntimeEnv', () => {
  it('injects the user-scope intermediate root when Settings env omits it', () => {
    const resolved = withGpuHostRuntimeEnv(cli);
    const expected = appPathService.getUserResourcePaths().gpuIntermediateRoot;
    expect(hostGpuIntermediateRoot()).toBe(expected);
    expect(path.basename(expected)).toBe('gpu-tool-intermediate');
    expect(resolved.env[GPU_INTERMEDIATE_ROOT_ENV]).toBe(expected);
    expect(cli.env).toEqual({});
  });

  it('keeps an explicit Settings override', () => {
    const override = path.join('isolated', 'task-root');
    const resolved = withGpuHostRuntimeEnv({
      ...cli,
      env: { [GPU_INTERMEDIATE_ROOT_ENV]: override },
    });
    expect(resolved.env[GPU_INTERMEDIATE_ROOT_ENV]).toBe(override);
  });

  it('forwards the DXC host directory while preserving the Settings override', () => {
    vi.stubEnv('GPU_TOOL_DXC_TOOLS_PATH', 'host-dxc');
    try {
      expect(withGpuHostRuntimeEnv(cli).env.GPU_TOOL_DXC_TOOLS_PATH).toBe('host-dxc');
      expect(
        withGpuHostRuntimeEnv({ ...cli, env: { GPU_TOOL_DXC_TOOLS_PATH: 'settings-dxc' } }).env.GPU_TOOL_DXC_TOOLS_PATH,
      ).toBe('settings-dxc');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
