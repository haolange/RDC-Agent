import { getElectronApi } from '../../../../platform/getElectronApi';
import type { GpuRuntimeOverview } from '@shared/types/gpuRuntime';

export async function trustMcp(projectRoot: string, descriptorId: string): Promise<GpuRuntimeOverview | undefined> {
  return getElectronApi()?.gpuRuntime.trustMcp(projectRoot, descriptorId);
}

export async function revokeMcp(projectRoot: string, descriptorId: string): Promise<GpuRuntimeOverview | undefined> {
  return getElectronApi()?.gpuRuntime.revokeMcp(projectRoot, descriptorId);
}
