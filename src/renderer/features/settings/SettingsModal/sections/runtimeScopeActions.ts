import { getElectronApi } from '../../../../platform/getElectronApi';
import type { GpuRuntimeOverview } from '@shared/types/gpuRuntime';

const gpuRuntime = () => getElectronApi()?.gpuRuntime;

export async function validateScopedResource(
  request: Parameters<NonNullable<ReturnType<typeof gpuRuntime>>['validateResource']>[0],
) {
  return gpuRuntime()?.validateResource(request);
}

export async function upsertScopedResource(
  request: Parameters<NonNullable<ReturnType<typeof gpuRuntime>>['upsertResource']>[0],
) {
  return getElectronApi()?.gpuRuntime.upsertResource(request);
}

export async function deleteScopedResource(
  kind: Parameters<NonNullable<ReturnType<typeof gpuRuntime>>['deleteResource']>[0],
  scope: Parameters<NonNullable<ReturnType<typeof gpuRuntime>>['deleteResource']>[1],
  id: string,
  projectRoot?: string,
): Promise<GpuRuntimeOverview | undefined> {
  return getElectronApi()?.gpuRuntime.deleteResource(kind, scope, id, projectRoot);
}

export async function revealResourceLocation(sourcePath: string): Promise<void> {
  await gpuRuntime()?.revealResource(sourcePath);
}

export async function importScopedResource(
  request: Parameters<NonNullable<ReturnType<typeof gpuRuntime>>['importResource']>[0],
) {
  return gpuRuntime()?.importResource(request);
}
