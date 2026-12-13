import { z } from 'zod';
import { AppError } from '@shared/errors/appError';
import { unknownRdcOperationError } from './rdcOperationNames';

export const RdcDiscoverySchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('search'),
      query: z.string().trim().min(1).max(200),
      limit: z.number().int().min(1).max(20).default(8),
    })
    .strict(),
  z.object({ kind: z.literal('describe'), operation: z.string().regex(/^rd[.][a-z_]+[.][a-z0-9_]+$/) }).strict(),
  z
    .object({
      kind: z.literal('list'),
      limit: z.number().int().min(1).max(20).default(20),
      cursor: z
        .object({
          offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
          fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .strict()
        .optional(),
    })
    .strict(),
]);
export const RdcShellInputSchema = z.union([
  z
    .object({
      operation: z.string().regex(/^rd[.][a-z_]+[.][a-z0-9_]+$/),
      args: z.record(z.string(), z.unknown()),
      experimentId: z.string().trim().min(1).max(128).optional(),
    })
    .strict(),
  z.object({ discovery: RdcDiscoverySchema }).strict(),
]);
export type RdcShellInput = z.infer<typeof RdcShellInputSchema>;

/** The model-facing JSON schema of a catalog query, shared by every entry point that answers one. */
export const RDC_DISCOVERY_PARAMETER = {
  type: 'object',
  additionalProperties: false,
  required: ['kind'],
  properties: {
    kind: { enum: ['search', 'describe', 'list'] },
    query: {
      type: 'string',
      description:
        'Rank frozen operation names, descriptions, and supporting fields. Search may be truncated. Use list for complete frozen capability coverage and describe for one operation contract.',
    },
    limit: { type: 'integer', minimum: 1, maximum: 20 },
    operation: { type: 'string' },
    cursor: {
      type: 'object',
      additionalProperties: false,
      required: ['offset', 'fingerprint'],
      properties: {
        offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        fingerprint: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      },
    },
  },
  oneOf: [
    {
      type: 'object',
      properties: { kind: { const: 'search' }, query: {}, limit: {} },
      required: ['query'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: { kind: { const: 'describe' }, operation: {} },
      required: ['operation'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: { kind: { const: 'list' }, cursor: {}, limit: {} },
      additionalProperties: false,
    },
  ],
};
export type RdcDiscoveryRequest = z.infer<typeof RdcDiscoverySchema>;

/** Catalog-dependent query validation is identical at approval and execution. */
export function assertRdcDiscovery(
  request: RdcDiscoveryRequest,
  view: { readonly definitions: readonly { name: string }[]; readonly fingerprint: string },
): void {
  if (request.kind === 'describe' && !view.definitions.some((item) => item.name === request.operation)) {
    throw unknownRdcOperationError(
      request.operation,
      view.definitions.map((item) => item.name),
    );
  }
  if (request.kind === 'list' && request.cursor) {
    if (request.cursor.fingerprint !== view.fingerprint)
      throw new AppError('RDC_DISCOVERY_CURSOR', 'frozen catalog fingerprint mismatch.');
    if (request.cursor.offset > view.definitions.length)
      throw new AppError('RDC_DISCOVERY_CURSOR', 'offset is outside the frozen catalog.');
  }
}

/** Validate the same exclusive input before classification and before execution. */
export function parseShellRdcInput(params: { command?: unknown; rdc?: unknown }): RdcShellInput | null {
  const hasCommand = typeof params.command === 'string' && params.command.trim().length > 0;
  const hasRdc = params.rdc !== undefined;
  if (hasCommand === hasRdc || (params.command !== undefined && !hasCommand)) {
    throw new AppError('SHELL_INPUT', 'provide exactly one of command or rdc.');
  }
  return hasRdc ? RdcShellInputSchema.parse(params.rdc) : null;
}
