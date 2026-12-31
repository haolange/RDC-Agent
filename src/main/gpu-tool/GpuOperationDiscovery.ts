import { GPU_DISCOVERY_OPERATIONS } from '@shared/constants/gpuDiscoveryOperations';
import { AppError } from '@shared/errors/appError';
import {
  isMainOwnedGpuIdentityKey,
  gpuCapabilityPolicy,
  gpuCatalogCapabilitySummary,
  gpuOperationCapability,
} from './GpuOperationPolicy';
import { operationFingerprint, type GpuOperationDefinition } from './GpuOperationCatalog';
import { isReadOnlyGpuObservation } from './gpuQuarantineDecision';
import { assertGpuDiscovery, type GpuDiscoveryRequest } from './GpuToolInput';
import type { GpuTurnBinding } from './GpuTurnBindings';

/** The operations one entry point may call: their definitions and the fingerprint list cursors are bound to. */
export interface GpuCatalogView {
  readonly definitions: readonly GpuOperationDefinition[];
  readonly fingerprint: string;
}

/** The binding's frozen catalog, or the part of it an entry point admits, with that part's own fingerprint. */
export function gpuCatalogView(
  binding: GpuTurnBinding,
  admits?: (definition: GpuOperationDefinition) => boolean,
): GpuCatalogView {
  if (operationFingerprint(binding.definitions) !== binding.definitionsFingerprint)
    throw new AppError('GPU_EXECUTION_DENIED', 'invalid frozen catalog.');
  const definitions = binding.definitions as readonly GpuOperationDefinition[];
  if (!admits) return { definitions, fingerprint: binding.definitionsFingerprint };
  const admitted = definitions.filter(admits);
  return { definitions: admitted, fingerprint: operationFingerprint(admitted) };
}

/** Observation can inspect any contract but only enumerate operations it may run. */
export function gpuDiscoveryView(
  binding: GpuTurnBinding,
  request: GpuDiscoveryRequest,
  discovery: 'observe' | 'full',
): GpuCatalogView {
  return gpuCatalogView(
    binding,
    discovery === 'observe' && request.kind !== 'describe' ? isReadOnlyGpuObservation : undefined,
  );
}

function callableGpuDefinition(definition: GpuOperationDefinition): Record<string, unknown> {
  const inputSchema = structuredClone(definition.input_schema);
  const properties = inputSchema.properties as Record<string, unknown> | undefined;
  const hostSuppliedIdentity = Object.keys(properties ?? {}).filter(isMainOwnedGpuIdentityKey);
  for (const key of hostSuppliedIdentity) delete properties?.[key];
  if (Array.isArray(inputSchema.required)) {
    inputSchema.required = inputSchema.required.filter(
      (key): key is string => typeof key === 'string' && !isMainOwnedGpuIdentityKey(key),
    );
  }
  return {
    name: definition.name,
    description: definition.description,
    scope: definition.scope,
    effects: definition.effects,
    evidence_kind: definition.evidence_kind,
    path_inputs: definition.path_inputs,
    input_schema: inputSchema,
    host_supplied_identity: hostSuppliedIdentity,
    returns_raw: definition.returns_raw,
  };
}

function searchGpuDefinitions(definitions: readonly GpuOperationDefinition[], query: string, limit: number) {
  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
  const matches = definitions
    .map((item, index) => {
      const name = item.name.toLowerCase();
      const description = item.description.toLowerCase();
      const schema = item.input_schema.properties;
      const parameterNames =
        schema && typeof schema === 'object' && !Array.isArray(schema) ? Object.keys(schema).join(' ') : '';
      const supportingText = [
        item.namespace,
        item.group,
        item.parameter_raw,
        item.returns_raw,
        parameterNames,
        item.evidence_kind,
      ]
        .filter((value): value is string => typeof value === 'string')
        .join(' ')
        .toLowerCase();
      let score = 0;
      let matchedTerms = 0;
      for (const term of terms) {
        if (name.includes(term)) {
          score += 12;
          matchedTerms += 1;
        } else if (description.includes(term)) {
          score += 4;
          matchedTerms += 1;
        } else if (supportingText.includes(term)) {
          score += 1;
          matchedTerms += 1;
        }
      }
      if (!matchedTerms) return null;
      if (name === query.toLowerCase()) score += 100;
      score += matchedTerms * matchedTerms;
      return { item, index, score };
    })
    .filter((entry): entry is { item: GpuOperationDefinition; index: number; score: number } => entry !== null)
    .sort((left, right) => right.score - left.score || left.index - right.index);
  return {
    matches: matches.slice(0, limit).map(({ item }) => ({
      name: item.name,
      description: item.description,
      scope: item.scope,
      effects: item.effects,
      evidence_kind: item.evidence_kind,
    })),
    total: matches.length,
    truncated: matches.length > limit,
  };
}

function listGpuDefinitions(view: GpuCatalogView, request: Extract<GpuDiscoveryRequest, { kind: 'list' }>) {
  const offset = request.cursor?.offset ?? 0;
  const { definitions } = view;
  const end = Math.min(offset + request.limit, definitions.length);
  return {
    total: definitions.length,
    offset,
    truncated: end < definitions.length,
    next: end < definitions.length ? { offset: end, fingerprint: view.fingerprint } : null,
    policy: gpuCapabilityPolicy(),
    capabilitySummary: gpuCatalogCapabilitySummary(definitions),
    operations: definitions.slice(offset, end).map((item) => ({
      name: item.name,
      scope: item.scope,
      effects: item.effects,
      evidence_kind: item.evidence_kind,
      capabilityAdmission: gpuOperationCapability(item),
    })),
  };
}

/** Answer a catalog query from the frozen view alone; it never reaches the replay. */
export function discoverGpuOperations(request: GpuDiscoveryRequest, view: GpuCatalogView) {
  assertGpuDiscovery(request, view);
  const data =
    request.kind === 'describe'
      ? callableGpuDefinition(view.definitions.find((item) => item.name === request.operation)!)
      : request.kind === 'list'
        ? listGpuDefinitions(view, request)
        : searchGpuDefinitions(view.definitions, request.query, request.limit);
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ fingerprint: view.fingerprint, data }) }],
    details: { operation: GPU_DISCOVERY_OPERATIONS[request.kind], exitCode: 0 },
  };
}
