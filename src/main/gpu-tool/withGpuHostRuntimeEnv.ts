import { appPathService } from '../runtime/AppPathService';
import type { GpuCliInvokerSettings } from '@shared/types/settings';

export const GPU_INTERMEDIATE_ROOT_ENV = 'GPU_TOOL_INTERMEDIATE_ROOT';

export function hostGpuIntermediateRoot(): string {
  return appPathService.getUserResourcePaths().gpuIntermediateRoot;
}

export function withGpuHostRuntimeEnv(settings: GpuCliInvokerSettings): GpuCliInvokerSettings {
  const env = { ...settings.env };
  for (const key of ['GPU_TOOL_ANDROID_ADB_PATH', 'GPU_TOOL_SPIRV_TOOLS_PATH', 'GPU_TOOL_DXC_TOOLS_PATH']) {
    env[key] ??= process.env[key] ?? '';
  }
  if (!env[GPU_INTERMEDIATE_ROOT_ENV]?.trim()) {
    env[GPU_INTERMEDIATE_ROOT_ENV] = hostGpuIntermediateRoot();
  }
  return { ...settings, env };
}
