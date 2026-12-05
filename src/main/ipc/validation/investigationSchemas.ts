import { z } from 'zod';
import { INVESTIGATION_OPAQUE_ID } from '@shared/types/renderdocInvestigation';
import { ipcNonEmptyString } from './IpcPayloadGuard';

const INVESTIGATION_HASH_RE = /^sha256:[a-fA-F0-9]{64}$/;

function investigationOpaqueId(maxLength: number, label: string) {
  return ipcNonEmptyString(maxLength, label).regex(
    INVESTIGATION_OPAQUE_ID,
    `${label} must be an opaque investigation id`,
  );
}

/** One record version: read it, or export it. */
export const InvestigationRecordArgsSchema = z.tuple([
  z
    .object({
      sessionId: investigationOpaqueId(128, 'sessionId'),
      artifactId: investigationOpaqueId(128, 'artifactId'),
      expectedHash: ipcNonEmptyString(80, 'expectedHash').regex(
        INVESTIGATION_HASH_RE,
        'expectedHash must be sha256:<64 hex>',
      ),
    })
    .strict(),
]);

export const InvestigationListArgsSchema = z.tuple([
  z
    .object({
      projectId: investigationOpaqueId(128, 'projectId'),
      sessionId: investigationOpaqueId(128, 'sessionId'),
      cursor: z
        .object({ createdAt: z.iso.datetime(), artifactId: investigationOpaqueId(128, 'artifactId') })
        .strict()
        .optional(),
    })
    .strict(),
]);
