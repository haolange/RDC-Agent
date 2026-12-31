import { z } from 'zod';
import { getElectronApi } from '../../../../platform/getElectronApi';
import type { GpuRuntimeOverview } from '@shared/types/gpuRuntime';

const runtime = () => getElectronApi()?.gpuRuntime;

export async function trustHook(
  projectRoot: string | null | undefined,
  hookId: string,
): Promise<GpuRuntimeOverview | undefined> {
  return runtime()?.trustHook(projectRoot ?? undefined, hookId);
}

export async function revokeHook(
  projectRoot: string | null | undefined,
  hookId: string,
): Promise<GpuRuntimeOverview | undefined> {
  return runtime()?.revokeHook(projectRoot ?? undefined, hookId);
}

export async function getGpuOverview(projectRoot: string): Promise<GpuRuntimeOverview | undefined> {
  return runtime()?.getOverview(projectRoot);
}

export async function testHook(
  event: Parameters<NonNullable<ReturnType<typeof runtime>>['testHook']>[0],
  projectRoot: string | undefined,
  hookId: string,
) {
  const receipt = await runtime()?.testHook(event, projectRoot, hookId);
  const { status } = z
    .object({
      hookId: z.literal(hookId),
      status: z.enum(['completed', 'failed', 'timed-out', 'untrusted', 'skipped']),
    })
    .parse(receipt);
  return { status, details: JSON.stringify(receipt, null, 2) };
}
