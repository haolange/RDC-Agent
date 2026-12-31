import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { AppError } from '@shared/errors/appError';
import { appPathService } from '../runtime/AppPathService';

/**
 * The GPU Tool operation catalog this build ships against: the skill guides were generated from it
 * (`scripts/generate-gpu-tool-guides.mjs` writes `resources/agent-runtime/gpu-tool-catalog-identity.json`).
 */
const CatalogIdentitySchema = z
  .object({
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
    toolCount: z.number().int().positive(),
  })
  .strict();

export type GpuCatalogIdentity = z.infer<typeof CatalogIdentitySchema>;

let packaged: GpuCatalogIdentity | null = null;

export function packagedGpuCatalogIdentity(): GpuCatalogIdentity {
  packaged ??= CatalogIdentitySchema.parse(
    JSON.parse(
      fs.readFileSync(path.join(appPathService.getBuiltinAgentRuntimeRoot(), 'gpu-tool-catalog-identity.json'), 'utf8'),
    ),
  );
  return packaged;
}

const VersionCatalogSchema = z.object({
  schema_version: z.string(),
  fingerprint: z.string(),
  tool_count: z.number().int(),
});

const short = (fingerprint: string) => fingerprint.slice(0, 12);

/**
 * The installation must report the catalog it serves (`version --json`), serve that same catalog (`tools list`), and
 * that catalog must be the one this build ships against. A mismatch names both sides so the person knows which
 * GPU Tool to install.
 */
export function assertGpuCatalogIdentity(
  installed: { toolVersion: string; versionCatalog: unknown; served: { fingerprint: string; toolCount: number } },
  expected: GpuCatalogIdentity,
): void {
  const reported = VersionCatalogSchema.safeParse(installed.versionCatalog);
  if (!reported.success) {
    throw new AppError(
      'GPU_UPGRADE_REQUIRED',
      `GPU Tool ${installed.toolVersion} does not report its operation catalog.`,
    );
  }
  if (
    reported.data.fingerprint !== installed.served.fingerprint ||
    reported.data.tool_count !== installed.served.toolCount
  ) {
    throw new AppError(
      'GPU_CATALOG_MISMATCH',
      `GPU Tool ${installed.toolVersion} reports catalog ` +
        `${short(reported.data.fingerprint)} but serves ${short(installed.served.fingerprint)}.`,
    );
  }
  if (installed.served.fingerprint !== expected.fingerprint || installed.served.toolCount !== expected.toolCount) {
    throw new AppError(
      'GPU_CATALOG_MISMATCH',
      `GPU Tool ${installed.toolVersion} serves catalog ` +
        `${short(installed.served.fingerprint)} (${installed.served.toolCount} operations); this GPU Agent needs ` +
        `${short(expected.fingerprint)} (${expected.toolCount} operations).`,
    );
  }
}
