import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '@shared/errors/appError';

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + canonicalJson((value as Record<string, unknown>)[key]))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}
/** The canonical SHA-256 of a value: native arguments, results and replacement sets are compared by it. */
export const gpuDigest = (value: unknown): string => createHash('sha256').update(canonicalJson(value)).digest('hex');
export function operationFingerprint(definitions: readonly unknown[]): string {
  return createHash('sha256').update(canonicalJson(definitions)).digest('hex');
}
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
const effects = new Set([
  'replay_position',
  'replay_position_temporary',
  'artifact_write',
  'remote_control',
  'lifecycle',
  'global_config',
  'desktop_window',
  'context_metadata',
  'shader_debug',
  'shader_replacement',
  'artifact_delete',
  'external_tool',
]);
/**
 * How long an operation may run without reporting progress before GPU Tool judges it stuck. Every catalog entry
 * publishes the range a request may choose from; there is no fixed duration.
 */
export const GpuExecutionBudgetSchema = z
  .strictObject({
    rule: z.literal('no_progress'),
    default_no_progress_ms: z.number().int().positive(),
    min_no_progress_ms: z.number().int().positive(),
    max_no_progress_ms: z.number().int().positive(),
  })
  .refine(
    (budget) =>
      budget.min_no_progress_ms <= budget.default_no_progress_ms &&
      budget.default_no_progress_ms <= budget.max_no_progress_ms,
  );
export type GpuExecutionBudget = z.infer<typeof GpuExecutionBudgetSchema>;

export function validateDefinitions(value: unknown, count: unknown, fingerprint: unknown): GpuOperationDefinition[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    count !== value.length ||
    typeof fingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/.test(fingerprint)
  )
    throw new AppError(
      'GPU_UPGRADE_REQUIRED',
      'incomplete operation catalog. Use a CLI providing the complete current operation contract.',
    );
  const names = new Set<string>();
  for (const raw of value) {
    if (
      !raw ||
      typeof raw !== 'object' ||
      typeof raw.name !== 'string' ||
      !/^[a-z_]+\.[a-z_]+$/.test(raw.name) ||
      names.has(raw.name) ||
      raw.namespace !== raw.name.split('.')[0] ||
      !['global', 'context', 'replay', 'capture'].includes(raw.scope) ||
      !Array.isArray(raw.backends) ||
      raw.backends.some((backend: unknown) => typeof backend !== 'string') ||
      !Array.isArray(raw.effects) ||
      raw.effects.some((effect: unknown) => typeof effect !== 'string' || !effects.has(effect)) ||
      ![null, 'measurement', 'intervention', 'rollback'].includes(raw.evidence_kind) ||
      !GpuExecutionBudgetSchema.safeParse(raw.execution_budget).success ||
      raw.input_schema?.type !== 'object' ||
      raw.input_schema?.additionalProperties !== false ||
      !raw.input_schema.properties ||
      typeof raw.input_schema.properties !== 'object' ||
      !Array.isArray(raw.path_inputs) ||
      raw.path_inputs.some(
        (entry: Record<string, unknown> | null) =>
          !entry ||
          typeof entry.name !== 'string' ||
          !Object.hasOwn(raw.input_schema.properties, entry.name) ||
          !['read', 'write', 'read_directory'].includes(String(entry.access)),
      )
    ) {
      throw new AppError(
        'GPU_UPGRADE_REQUIRED',
        'unrecognized operation contract. Update GPU Tool and GPU Agent together.',
      );
    }
    names.add(raw.name);
  }
  if (operationFingerprint(value) !== fingerprint)
    throw new AppError('GPU_CATALOG_FINGERPRINT', 'operation definitions do not match their content fingerprint.');
  return value as GpuOperationDefinition[];
}

/** Only application-owned integration points are fixed here; model tools are discovered. */
export const GPU_APPLICATION_OPERATIONS: Record<
  string,
  { scope: string; effects: string[]; parameters: Record<string, string>; supplied: string[] }
> = {
  'capture.open_file': {
    scope: 'global',
    effects: ['lifecycle'],
    parameters: { file_path: 'string', read_only: 'boolean' },
    supplied: ['file_path', 'read_only'],
  },
  'capture.open_replay': {
    scope: 'global',
    effects: ['lifecycle'],
    parameters: { capture_file_id: 'string', options: 'object' },
    supplied: ['capture_file_id', 'options'],
  },
  'renderdoc.connect': {
    scope: 'global',
    effects: ['remote_control'],
    parameters: { options: 'object' },
    supplied: ['options'],
  },
  'session.get_context': { scope: 'context', effects: [], parameters: {}, supplied: [] },
  'session.clear_context': { scope: 'context', effects: ['lifecycle'], parameters: {}, supplied: [] },
  'session.get_replay_events': { scope: 'context', effects: [], parameters: {}, supplied: [] },
  'session.observe': {
    scope: 'context',
    effects: ['replay_position', 'artifact_write'],
    parameters: { out_path: 'string', event_id: 'integer', final_output: 'boolean', target: 'object' },
    supplied: ['out_path'],
  },
};
export function validateApplicationOperations(definitions: GpuOperationDefinition[]): void {
  for (const [name, expected] of Object.entries(GPU_APPLICATION_OPERATIONS)) {
    const definition = definitions.find((value) => value.name === name);
    const schema = definition?.input_schema as
      { properties?: Record<string, { type?: string }>; required?: string[] } | undefined;
    if (
      !definition ||
      definition.scope !== expected.scope ||
      canonicalJson([...definition.effects].sort()) !== canonicalJson([...expected.effects].sort()) ||
      Object.entries(expected.parameters).some(([key, type]) => schema?.properties?.[key]?.type !== type) ||
      (schema?.required ?? []).some((key) => !expected.supplied.includes(key))
    ) {
      throw new AppError(
        'GPU_UPGRADE_REQUIRED',
        `application operation ${name} is missing or has an incompatible contract. Update GPU Tool and GPU Agent together.`,
      );
    }
  }
}

export interface GpuOperationDefinition extends Record<string, unknown> {
  name: string;
  namespace: string;
  description: string;
  input_schema: Record<string, unknown>;
  scope: 'global' | 'context' | 'replay' | 'capture';
  effects: string[];
  /** Vendor libraries the operation loads; empty when it needs none. */
  backends: string[];
  evidence_kind: 'measurement' | 'intervention' | 'rollback' | null;
  path_inputs: Array<{ name: string; access: 'read' | 'write' | 'read_directory' }>;
  execution_budget: GpuExecutionBudget;
}
