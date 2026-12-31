import { z } from 'zod';
import { charsToTokens } from '@shared/utils/tokens';
import { AppError } from '@shared/errors/appError';
import { hashScopedResource } from '../runtime/ScopedResourceResolver';
import type { PromptSegment } from '@shared/types/gpuRuntime';

const GpuDelegationSchema = z.object({ gpu: z.object({ requiresLease: z.literal(true) }).strict() }).strict();

export function resolveGpuDelegation(extensions?: Record<string, Record<string, boolean>>): {
  requiresLease: boolean;
  segments: PromptSegment[];
} {
  if (extensions === undefined) return { requiresLease: false, segments: [] };
  const result = GpuDelegationSchema.safeParse(extensions);
  if (!result.success)
    throw new AppError(
      'GPU_LEASE_DELEGATE_DENIED',
      `unsupported domain capability request: domainExtensions accepts only {"gpu":{"requiresLease":true}}; received ${JSON.stringify(extensions)}.`,
    );
  const content =
    '# GPU Lease\n\nA delegated parent GPU lease is required. Operations are serial, limited by the frozen authorization, and the lease must be released when this child settles.';
  return {
    requiresLease: true,
    segments: [
      {
        id: 'delegation:gpu',
        kind: 'delegation-capsule',
        scope: 'runtime',
        sourcePath: 'runtime://gpu-tool/delegation',
        sourceHash: hashScopedResource(content),
        precedence: 0,
        content,
        stability: 'volatile',
        tokenEstimate: charsToTokens(content.length),
      },
    ],
  };
}
