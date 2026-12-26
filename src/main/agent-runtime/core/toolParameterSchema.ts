import type { JsonSchema } from './types';

/** Keywords whose value is a subschema, a list of subschemas, or a map of subschemas. */
const SUBSCHEMA_KEYS = new Set([
  'items',
  'additionalProperties',
  'not',
  'if',
  'then',
  'else',
  'contains',
  'propertyNames',
  'unevaluatedItems',
  'unevaluatedProperties',
  'additionalItems',
]);
const SUBSCHEMA_LIST_KEYS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);
const SUBSCHEMA_MAP_KEYS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);

/** The subschemas directly under a schema node, each with its path suffix. */
export function subschemaEntries(node: Record<string, unknown>): Array<[string, unknown]> {
  const entries: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(node)) {
    const list = SUBSCHEMA_LIST_KEYS.has(key) || (SUBSCHEMA_KEYS.has(key) && Array.isArray(value));
    if (list && Array.isArray(value)) value.forEach((child, index) => entries.push([`${key}.${index}`, child]));
    else if (SUBSCHEMA_KEYS.has(key)) entries.push([key, value]);
    else if (SUBSCHEMA_MAP_KEYS.has(key) && isRecord(value))
      for (const [name, child] of Object.entries(value)) entries.push([`${key}.${name}`, child]);
  }
  return entries;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** One object-key policy for validation, provider tools and tool_search. */
export function toolParameterSchema(schema: JsonSchema): JsonSchema {
  return closeDeclaredObjects(schema) as JsonSchema;
}

/** Adds `additionalProperties: false` to every object schema that declares `properties` and leaves extras open. */
function closeDeclaredObjects(node: unknown): unknown {
  if (!isRecord(node)) return node;
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (SUBSCHEMA_KEYS.has(key))
      output[key] = Array.isArray(value) ? value.map(closeDeclaredObjects) : closeDeclaredObjects(value);
    else if (SUBSCHEMA_LIST_KEYS.has(key) && Array.isArray(value)) output[key] = value.map(closeDeclaredObjects);
    else if (SUBSCHEMA_MAP_KEYS.has(key) && isRecord(value))
      output[key] = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [name, closeDeclaredObjects(child)]),
      );
    else output[key] = value;
  }
  const declaresObject = node.type === 'object' || (Array.isArray(node.type) && node.type.includes('object'));
  if (
    declaresObject &&
    isRecord(node.properties) &&
    node.additionalProperties === undefined &&
    node.unevaluatedProperties === undefined
  ) {
    output.additionalProperties = false;
  }
  return output;
}
