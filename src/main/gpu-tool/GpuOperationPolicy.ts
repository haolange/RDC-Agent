import fs from 'node:fs';
import path from 'node:path';
import { allowsNativeGpuExecution } from '@shared/constants/toolAccess';
import { AppError } from '@shared/errors/appError';
import { safeResolvePath } from '../runtime/toolFiles';
import {
  assertFileReadBoundary,
  assertFileWriteBoundary,
  fileOperationBoundary,
} from '../runtime/FileOperationBoundary';
import { operationFingerprint } from './GpuOperationCatalog';
import { unknownGpuOperationError } from './gpuOperationNames';
import { assertGpuContextLeaseOwnership, getGpuContextLease } from './GpuRuntimeContextRegistry';
import type { GpuOperationDefinition } from './GpuOperationCatalog';
import type { ToolExecutionContext } from '../agent-runtime/agent/AgentTool';

const allowedEffects = new Set([
  'replay_position',
  'replay_position_temporary',
  'artifact_write',
  'context_metadata',
  'shader_debug',
  'shader_replacement',
  'external_tool',
]);
const scopes = new Set(['global', 'context', 'replay', 'capture']);
const routineReplayEffects = new Set(['replay_position', 'replay_position_temporary', 'artifact_write']);
const identityKey =
  /^(session_?id|context_?id|daemon_?context|target_?context_?id|owner_?session_?id|owner_?lease_?id|runtime_?owner|remote_?id|capture_?file_?id)$/i;
export const isMainOwnedGpuIdentityKey = (key: string): boolean => identityKey.test(key);
function denied(message: string): never {
  throw new AppError('GPU_EXECUTION_DENIED', message);
}

type GpuBindingScope = Pick<
  ToolExecutionContext,
  'sessionId' | 'projectId' | 'turnId' | 'accessCeiling' | 'excludeGpuLeaseTools' | 'gpuBinding'
>;

/** Native execution: a full access ceiling over the owning lease, before approval and before the native call. */
export function assertGpuBindingOwnership(context?: GpuBindingScope) {
  if (!context || !allowsNativeGpuExecution(context))
    denied('native GPU execution requires a full access ceiling and the owning turn.');
  return assertGpuLeaseBinding(context);
}

/**
 * The owning turn still holds the lease, context, replay and catalog its binding froze; a read-only observation needs
 * no more than this.
 */
export function assertGpuLeaseBinding(context?: GpuBindingScope) {
  if (!context || context.excludeGpuLeaseTools || !context.sessionId || !context.projectId || !context.turnId) {
    denied('GPU access requires the owning turn.');
  }
  const lease = assertGpuContextLeaseOwnership({ sessionId: context.sessionId, projectId: context.projectId });
  const retained = !lease ? getGpuContextLease(context.sessionId) : null;
  if (retained?.ownerProjectId === context.projectId && retained.quarantineReason) {
    throw new AppError(
      'GPU_CONTEXT_QUARANTINED',
      'replay outcome is uncertain, so the replay is isolated; the runtime rebuilds it, or recover it with gpu capture_recover.',
    );
  }
  const binding = context.gpuBinding;
  const identity = binding?.identity;
  if (
    !lease ||
    !identity ||
    identity.version !== lease.version ||
    identity.contextId !== lease.contextId ||
    identity.ownerSessionId !== context.sessionId
  ) {
    denied(
      'the replay this turn was bound to has been rebuilt or replaced, so this call cannot use the old binding. ' +
        'The runtime re-prepares the binding itself when the rebuild finishes: wait for it, then repeat the call. ' +
        'If the replay stays unavailable, request controlled recovery with gpu action capture_recover (owning General only).',
    );
  }
  if (
    lease.ownerSessionId !== context.sessionId ||
    lease.ownerProjectId !== context.projectId ||
    lease.contextId === 'default' ||
    !lease.runtimeContext.replaySessionId ||
    !binding.cli.enabled ||
    !binding.cli.command.trim()
  )
    denied('requires a frozen binding and an owned replay session.');
  if (
    identity.runtimeContext?.captureFileId !== lease.runtimeContext.captureFileId ||
    identity.runtimeContext?.replaySessionId !== lease.runtimeContext.replaySessionId
  ) {
    denied('capture/replay identity changed since prepareTurn.');
  }
  if (operationFingerprint(binding.definitions) !== binding.definitionsFingerprint) denied('invalid frozen catalog.');
  return lease;
}

/**
 * Put the owning replay into an operation that acts on it. A schema that offers `session_id` as one alternative (beside
 * a device or an application) gets the replay when the call names none of the others; a call that names another one
 * never touches the replay, so it has no position to move or restore.
 */
function bindReplayTarget(
  definition: GpuOperationDefinition,
  args: Record<string, unknown>,
  replaySessionId: string,
): GpuOperationDefinition {
  if (definition.scope === 'replay') {
    args.session_id = replaySessionId;
    return definition;
  }
  const alternatives = definition.input_schema.oneOf as Array<{ required?: string[] }> | undefined;
  const keys = alternatives?.flatMap((alternative) => alternative.required ?? []) ?? [];
  if (!keys.includes('session_id')) return definition;
  if (args.session_id === undefined && !keys.some((key) => args[key] !== undefined)) args.session_id = replaySessionId;
  if (args.session_id !== undefined) return definition;
  return { ...definition, effects: definition.effects.filter((effect) => !effect.startsWith('replay_position')) };
}

/** A declared path input: inside the file boundary, and a file or directory when the operation reads it. */
function resolvePathInput(
  item: unknown,
  access: GpuOperationDefinition['path_inputs'][number]['access'],
  context: ToolExecutionContext,
): string {
  if (typeof item !== 'string') denied('invalid filesystem input');
  const resolved = safeResolvePath(item, undefined, context);
  if (access === 'write') {
    assertFileWriteBoundary(resolved);
    return resolved;
  }
  assertFileReadBoundary(resolved);
  const stat = fs.statSync(resolved);
  if (access === 'read_directory' ? !stat.isDirectory() : !stat.isFile() && !stat.isDirectory())
    denied('filesystem input has the wrong kind');
  return resolved;
}

/** A conservative capability boundary, not argument/path/approval authorization. */
export function gpuOperationCapability(definition: GpuOperationDefinition | undefined): {
  available: boolean;
  reason: string | null;
} {
  if (
    !definition ||
    !scopes.has(definition.scope) ||
    !Array.isArray(definition.effects) ||
    definition.effects.some((effect) => !allowedEffects.has(effect))
  ) {
    return { available: false, reason: 'operation capability is unavailable to the replay owner' };
  }
  if (definition.name === 'graph.diff_captures')
    return { available: false, reason: 'it needs a second replay; use the gpu action capture_compare' };
  if (
    definition.effects.includes('shader_replacement') &&
    definition.evidence_kind !== 'intervention' &&
    definition.evidence_kind !== 'rollback'
  )
    return { available: false, reason: 'replay replacement lacks its intervention or rollback contract' };
  if (
    !Array.isArray(definition.prerequisites) ||
    definition.prerequisites.some(
      (item: unknown) =>
        !item ||
        typeof item !== 'object' ||
        (!(
          (item as { requires?: unknown }).requires === 'session_id' &&
          (definition.scope === 'replay' || definition.scope === 'context')
        ) &&
          !((item as { requires?: unknown }).requires === 'capture_file_id' && definition.scope === 'capture')),
    )
  ) {
    return { available: false, reason: 'unknown prerequisite' };
  }
  return { available: true, reason: null };
}

/** A reversible intervention needs a rollback on the same replay that undoes precisely its non-routine effects. */
export function revertsIntervention(rollback: GpuOperationDefinition, change: GpuOperationDefinition): boolean {
  if (
    change.scope !== 'replay' ||
    change.evidence_kind !== 'intervention' ||
    rollback.scope !== 'replay' ||
    rollback.evidence_kind !== 'rollback' ||
    !gpuOperationCapability(rollback).available
  )
    return false;
  const changes = change.effects.filter((effect) => !routineReplayEffects.has(effect));
  const restores = rollback.effects.filter((effect) => !routineReplayEffects.has(effect));
  return (
    changes.length > 0 &&
    changes.every((effect) => restores.includes(effect)) &&
    restores.every((effect) => changes.includes(effect))
  );
}

export function gpuCapabilityPolicy() {
  return {
    source: 'main-operation-policy',
    scope: 'scope-effects-prerequisites-only',
    allowedScopes: [...scopes],
    allowedEffects: [...allowedEffects],
    argumentChecksStillRequired: true,
    isAuthorization: false,
  };
}

/** Complete frozen definition coverage, never a native state or recovery observation. */
export function gpuCatalogCapabilitySummary(definitions: readonly GpuOperationDefinition[]) {
  const admitted = definitions.filter((item) => gpuOperationCapability(item).available);
  return {
    coverage: 'complete-frozen-catalog',
    checkedOperations: definitions.length,
    admittedOperations: admitted.length,
    deniedOperations: definitions.length - admitted.length,
    admittedEffects: [...new Set(admitted.flatMap((item) => item.effects))].sort(),
    isNativeStateObservation: false,
  };
}

const MAX_LISTED = 20;
const list = (items: readonly unknown[]): string =>
  items
    .slice(0, MAX_LISTED)
    .map((item) => JSON.stringify(item))
    .join(', ') + (items.length > MAX_LISTED ? `, ... (${items.length} in total)` : '');
const valueType = (value: unknown): string => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);

/** One accepted shape of an alternative: its required keys, then its optional keys marked with a question mark. */
function describeShape(schema: Record<string, unknown>): string {
  const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
  const properties = schema.properties && typeof schema.properties === 'object' ? Object.keys(schema.properties) : [];
  const optional = properties.filter((key) => !required.includes(key)).map((key) => `${key}?`);
  return `{${[...required, ...optional].join(', ')}}`;
}

function validateValueConstraints(value: unknown, schema: Record<string, unknown>, location: string): void {
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  const matches = (type: unknown) =>
    type === 'null'
      ? value === null
      : type === 'array'
        ? Array.isArray(value)
        : type === 'object'
          ? !!value && typeof value === 'object' && !Array.isArray(value)
          : type === 'integer'
            ? typeof value === 'number' && Number.isSafeInteger(value)
            : type === 'number'
              ? typeof value === 'number' && Number.isFinite(value)
              : typeof value === type;
  if (types.length && !types.some(matches))
    denied(`${location} has an invalid type: expected ${types.join(' or ')}, got ${valueType(value)}.`);
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value)))
    denied(`${location} is not an allowed value: got ${JSON.stringify(value)}; allowed values: ${list(schema.enum)}.`);
  if (
    typeof value === 'number' &&
    (!Number.isFinite(value) ||
      (typeof schema.minimum === 'number' && value < schema.minimum) ||
      (typeof schema.maximum === 'number' && value > schema.maximum))
  )
    denied(
      `${location} is outside its bounds: got ${String(value)}; allowed ${String(schema.minimum ?? '-inf')} to ${String(schema.maximum ?? 'inf')}.`,
    );
}

function validateObjectArguments(value: object, schema: Record<string, unknown>, location: string): void {
  const record = value as Record<string, unknown>;
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  if (Array.isArray(schema.required)) {
    const missing = schema.required.filter((key) => typeof key !== 'string' || !Object.hasOwn(record, key));
    if (missing.length) denied(`${location} is missing required argument(s): ${missing.map(String).join(', ')}.`);
  }
  for (const [key, item] of Object.entries(record)) {
    if (schema.additionalProperties === false && !Object.hasOwn(properties, key))
      denied(`${location}.${key} is unknown; accepted keys: ${Object.keys(properties).join(', ')}.`);
    if (properties[key]) validateGpuArguments(item, properties[key], `${location}.${key}`);
  }
}

export function validateGpuArguments(value: unknown, schema: Record<string, unknown>, location = 'args'): void {
  const satisfies = (candidate: unknown): boolean => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) denied('invalid argument constraint');
    try {
      validateGpuArguments(value, candidate as Record<string, unknown>, location);
      return true;
    } catch {
      return false;
    }
  };
  if (Array.isArray(schema.oneOf)) {
    const matched = schema.oneOf.filter(satisfies).length;
    if (matched !== 1)
      denied(
        `${location} must match exactly one of these shapes: ${schema.oneOf
          .map((alternative) => describeShape(alternative as Record<string, unknown>))
          .join(' | ')}; it matched ${matched}. Give the keys of one shape only.`,
      );
  }
  if (schema.not && satisfies(schema.not)) {
    const conflicting = (schema.not as Record<string, unknown>).required;
    denied(
      `${location} contains conflicting parameters` +
        (Array.isArray(conflicting) ? `: ${conflicting.join(' and ')} cannot be given together.` : '.'),
    );
  }
  if (
    typeof value === 'string' &&
    ((typeof schema.minLength === 'number' && value.length < schema.minLength) ||
      (typeof schema.maxLength === 'number' && value.length > schema.maxLength))
  )
    denied(
      `${location} has invalid length ${value.length}; allowed ${String(schema.minLength ?? 0)} to ${String(schema.maxLength ?? 'unbounded')}.`,
    );
  if (
    Array.isArray(value) &&
    ((typeof schema.minItems === 'number' && value.length < schema.minItems) ||
      (typeof schema.maxItems === 'number' && value.length > schema.maxItems))
  )
    denied(
      `${location} has invalid item count ${value.length}; allowed ${String(schema.minItems ?? 0)} to ${String(schema.maxItems ?? 'unbounded')}.`,
    );
  validateValueConstraints(value, schema, location);
  if (value && typeof value === 'object' && !Array.isArray(value)) validateObjectArguments(value, schema, location);
  if (Array.isArray(value))
    for (const [index, item] of value.entries())
      validateGpuArguments(item, (schema.items ?? {}) as Record<string, unknown>, `${location}[${index}]`);
}
const identityKeyName = (key: string) => key.replace(/_/g, '').toLowerCase();

/** The value main uses for each identity key it knows; any other identity key has no value a caller could restate. */
function identityValues(
  context: ToolExecutionContext,
  replaySessionId: string,
  captureFileId: string | undefined,
): ReadonlyMap<string, string | undefined> {
  const contextId = context.gpuBinding?.identity?.contextId;
  return new Map(
    Object.entries({
      sessionid: replaySessionId,
      capturefileid: captureFileId,
      contextid: contextId,
      daemoncontext: contextId,
      targetcontextid: contextId,
      ownersessionid: context.sessionId ?? undefined,
    }),
  );
}

/** A replay identity key is accepted only when it restates the value main uses; a different one is refused. */
function checkIdentityKeys(value: unknown, known: ReadonlyMap<string, string | undefined>): void {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (isMainOwnedGpuIdentityKey(key)) {
      const used = known.get(identityKeyName(key));
      if (used === undefined)
        denied(`${key} is main-owned replay identity and cannot be set; omit ${key}, main supplies it.`);
      if (child !== used)
        denied(
          `${key} is main-owned replay identity: you gave ${JSON.stringify(child)} but this call uses ${JSON.stringify(used)}; omit ${key} or pass that value.`,
        );
    }
    checkIdentityKeys(child, known);
  }
}
export function authorizeGpuOperation(
  operation: string,
  input: Record<string, unknown>,
  context: ToolExecutionContext,
  replaySessionId: string,
  captureFileId?: string,
): { definition: GpuOperationDefinition; args: Record<string, unknown>; protectedPaths: string[] } {
  const binding = context.gpuBinding;
  if (!binding || operationFingerprint(binding.definitions) !== binding.definitionsFingerprint)
    denied('frozen catalog fingerprint is invalid');
  const frozen = binding.definitions.find((item) => item.name === operation) as GpuOperationDefinition | undefined;
  if (!frozen)
    throw unknownGpuOperationError(
      operation,
      (binding.definitions as readonly GpuOperationDefinition[]).map((item) => item.name),
    );
  const capability = gpuOperationCapability(frozen);
  if (!capability.available) denied(capability.reason!);
  checkIdentityKeys(input, identityValues(context, replaySessionId, captureFileId));
  const args = structuredClone(input);
  const definition = bindReplayTarget(frozen, args, replaySessionId);
  if (definition.scope === 'capture') {
    if (!captureFileId) denied('owning capture identity is missing');
    args.capture_file_id = captureFileId;
  }
  validateGpuArguments(args, definition.input_schema);
  if (
    definition.effects.includes('context_metadata') &&
    !['focus_pixel', 'focus_resource_id', 'focus_shader_id', 'notes'].includes(String(args.key))
  )
    denied('context field is application-owned');
  // VFS paths select nodes within this daemon, never filesystem paths or foreign contexts.
  if (definition.namespace === 'vfs') {
    if (
      typeof args.path !== 'string' ||
      !args.path.startsWith('/') ||
      args.path.includes('\\') ||
      args.path.split('/').some((part) => part === '..' || part === '.') ||
      ![
        '',
        'context',
        'artifacts',
        'draws',
        'passes',
        'resources',
        'textures',
        'buffers',
        'pipeline',
        'shaders',
        'debug',
      ].includes(args.path.split('/')[1])
    )
      denied('invalid virtual path');
  }
  const protectedPaths = new Set<string>();
  const checkProtected = (file: string) => {
    if (fileOperationBoundary(file).protected) protectedPaths.add(file);
  };
  for (const entry of definition.path_inputs) {
    const value = args[entry.name];
    if (value === undefined || value === null) continue;
    const check = (item: unknown): string => {
      const resolved = resolvePathInput(item, entry.access, context);
      checkProtected(resolved);
      return resolved;
    };
    args[entry.name] = Array.isArray(value) ? value.map(check) : check(value);
  }
  // Compiler escape hatches are not granted by a descriptive catalog.
  if (
    args.additional_args !== undefined &&
    (!Array.isArray(args.additional_args) ||
      args.additional_args.some(
        (flag) =>
          !['-Od', '-O0', '-O1', '-O2', '-O3', '-Zi', '-WX', '-Ges', '-Gis', '-Zpr', '-Zpc'].includes(String(flag)),
      ))
  )
    denied('compiler flags require a dedicated host entry point');
  if (typeof args.source_text === 'string' || typeof args.source_path === 'string') {
    const includes = Array.isArray(args.include_dirs) ? (args.include_dirs as string[]) : [];
    const visited = new Set<string>();
    const inspect = (source: string, directory: string, depth: number): void => {
      if (depth > 16 || source.length > 1024 * 1024 || visited.size > 64) denied('shader include budget exceeded');
      for (const match of source.matchAll(/^\s*#\s*include\s*["<]([^">]+)[">]/gm)) {
        const name = match[1];
        if (path.isAbsolute(name) || name.includes(':') || name.split(/[\\/]/).includes('..'))
          denied('shader include escapes its allowed directories');
        const file = [directory, ...includes]
          .map((root) => safeResolvePath(path.join(root, name), undefined, context))
          .find((candidate) => fs.existsSync(candidate));
        if (!file) denied('shader include cannot be resolved inside the allowed directories');
        if (visited.has(file)) continue;
        checkProtected(file);
        assertFileReadBoundary(file);
        visited.add(file);
        inspect(fs.readFileSync(file, 'utf8'), path.dirname(file), depth + 1);
      }
    };
    const sourcePath = typeof args.source_path === 'string' ? args.source_path : undefined;
    if (sourcePath && fs.statSync(sourcePath).size > 1024 * 1024) denied('shader source budget exceeded');
    inspect(
      sourcePath ? fs.readFileSync(sourcePath, 'utf8') : String(args.source_text),
      sourcePath ? path.dirname(sourcePath) : (context.projectRootPath ?? context.workspaceRoot),
      0,
    );
  }
  return { definition, args, protectedPaths: [...protectedPaths] };
}
