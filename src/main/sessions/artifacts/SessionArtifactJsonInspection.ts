import { createHash } from 'node:crypto';
import { SessionArtifactError } from './sessionArtifactContract';
import { isSessionArtifactizedEnvelope } from './sessionArtifactContract';

/** One decoding step from the file bytes to the text shown, with the hash of what that step produced. */
export interface ArtifactJsonLayer {
  kind: 'file' | 'json-chunks' | 'json-text' | 'json-string';
  pointer?: string;
  bytes: number;
  sha256: string;
}

function parse(text: string, layer: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new SessionArtifactError('ARTIFACT_JSON_INVALID', `JSON layer ${layer} is not valid JSON.`);
  }
}

function digest(kind: ArtifactJsonLayer['kind'], bytes: Buffer, pointer?: string) {
  return {
    kind,
    ...(pointer === undefined ? {} : { pointer }),
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

function selectText(value: unknown, pointer: string): string {
  if (
    typeof pointer !== 'string' ||
    pointer.length > 256 ||
    (pointer !== '' && !pointer.startsWith('/')) ||
    /~(?:[^01]|$)/.test(pointer)
  ) {
    throw new SessionArtifactError(
      'ARTIFACT_JSON_POINTER_INVALID',
      'Use an RFC 6901 pointer of at most 256 characters.',
    );
  }
  let current = value;
  for (const segment of pointer === '' ? [] : pointer.slice(1).split('/')) {
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, key)) {
      throw new SessionArtifactError(
        'ARTIFACT_JSON_POINTER_INVALID',
        'The pointer does not select an own JSON property.',
      );
    }
    current = (current as Record<string, unknown>)[key];
  }
  if (typeof current !== 'string') {
    throw new SessionArtifactError('ARTIFACT_JSON_POINTER_INVALID', 'Each pointer must select a string.');
  }
  return current;
}

/** Pure data decoding of already-authorized bytes; never evaluates code or opens another path. */
export function decodeArtifactJson(bytes: Buffer, textPointers: string[]) {
  if (!Array.isArray(textPointers) || textPointers.length > 4) {
    throw new SessionArtifactError('ARTIFACT_JSON_INSPECTION_LIMIT', 'At most four JSON text pointers are allowed.');
  }
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) {
    throw new SessionArtifactError('ARTIFACT_JSON_INVALID', 'The artifact is not valid UTF-8.');
  }
  let value = parse(text, 'file');
  const layers = [digest('file', bytes)];
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).encoding === 'json-chunks'
  ) {
    const chunks = (value as Record<string, unknown>).chunks;
    if (!Array.isArray(chunks) || !chunks.every((chunk) => typeof chunk === 'string')) {
      throw new SessionArtifactError('ARTIFACT_JSON_INVALID', 'The json-chunks envelope contains invalid chunks.');
    }
    const joined = chunks.join('');
    value = parse(joined, 'json-chunks');
    layers.push(digest('json-chunks', Buffer.from(joined, 'utf8')));
  }
  const details = isSessionArtifactizedEnvelope(value) ? value.details : null;
  const sourceResultTruncated =
    details && typeof details === 'object' && 'truncated' in details && typeof details.truncated === 'boolean'
      ? details.truncated
      : undefined;
  for (const [index, pointer] of textPointers.entries()) {
    const selected = selectText(value, pointer);
    value = parse(selected, `text pointer ${index + 1}`);
    layers.push(digest('json-text', Buffer.from(selected, 'utf8'), pointer));
  }
  return { value, layers, sourceResultTruncated };
}

export interface ArtifactJsonTextView {
  /** The RFC 6901 pointer the view starts from: '' for the whole artifact, /content/N/text for a tool result's text. */
  pointer: string;
  /** The path actually walked, when the requested pointer was written too shallow and a unique deeper key was followed. */
  resolvedPointer?: string;
  sha256: string;
  bytes: number;
  layers: ArtifactJsonLayer[];
  sourceResultTruncated?: boolean;
}

const MAX_EXPANDED_NODES = 100_000;

/** A JSON object or array encoded in a string, or undefined for any other text. */
function embeddedJson(text: string): object | undefined {
  const start = text.trimStart()[0];
  if (start !== '{' && start !== '[') return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The value with every string that holds a JSON object or array replaced by that value, for display. */
function expandEmbeddedJson(value: unknown): unknown {
  let nodes = 0;
  const expand = (node: unknown): unknown => {
    if (++nodes > MAX_EXPANDED_NODES)
      throw new SessionArtifactError('ARTIFACT_JSON_INSPECTION_LIMIT', 'JSON exceeds 100000 nodes.');
    if (typeof node === 'string') {
      const inner = embeddedJson(node);
      return inner === undefined ? node : expand(inner);
    }
    if (Array.isArray(node)) return node.map(expand);
    if (node && typeof node === 'object')
      return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, expand(child)]));
    return node;
  };
  return expand(value);
}

const render = (value: unknown): string => JSON.stringify(expandEmbeddedJson(value), null, 2);

function describeNode(node: unknown): string {
  if (Array.isArray(node)) return `an array of length ${node.length}`;
  if (node && typeof node === 'object') {
    const keys = Object.keys(node);
    const shown = keys.slice(0, 40).join(', ');
    return `an object with keys: ${shown}${keys.length > 40 ? `, … (${keys.length} keys)` : ''}`;
  }
  return node === null ? 'null' : `a ${typeof node}`;
}

function parsePointer(pointer: string): string[] {
  if (pointer.length > 256 || (pointer !== '' && !pointer.startsWith('/')) || /~(?:[^01]|$)/.test(pointer))
    throw new SessionArtifactError(
      'ARTIFACT_JSON_POINTER_INVALID',
      'Use an RFC 6901 pointer of at most 256 characters, such as /body/events/0.',
    );
  return pointer === ''
    ? []
    : pointer
        .slice(1)
        .split('/')
        .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
}

const DESCENT_MAX_DEPTH = 8;
const DESCENT_MAX_NODES = 20_000;
const DESCENT_LISTED_PATHS = 8;

const escapeSegment = (key: string): string => key.replace(/~/g, '~0').replace(/\//g, '~1');
const pathText = (segments: readonly string[]): string => segments.map((key) => `/${escapeSegment(key)}`).join('');

/**
 * Every property named `key` below `root` (strings holding JSON included), depth first, as key paths. A property
 * that matches is not searched further. Past the depth or node limit the search finds nothing.
 */
function findDescendants(root: object, key: string): string[][] {
  const found: string[][] = [];
  const budget = { nodes: 0, exceeded: false };
  const visit = (node: unknown, path: string[]): void => {
    if (budget.exceeded || found.length > DESCENT_LISTED_PATHS || path.length >= DESCENT_MAX_DEPTH) return;
    if (++budget.nodes > DESCENT_MAX_NODES) {
      budget.exceeded = true;
      return;
    }
    const container = typeof node === 'string' ? embeddedJson(node) : node;
    if (!container || typeof container !== 'object') return;
    for (const [name, child] of Object.entries(container)) {
      if (name === key) found.push([...path, name]);
      else visit(child, [...path, name]);
    }
  };
  visit(root, []);
  return budget.exceeded ? [] : found;
}

/**
 * Follow a pointer, decoding a string that holds JSON whenever the pointer continues past it, so the caller never
 * needs to know which layer is a string. A missing key names where the walk stopped and what is there. With
 * `descend`, a missing non-numeric key that exists exactly once below the stopping point is followed there, and the
 * path actually walked is returned.
 */
function walk(
  root: unknown,
  pointer: string,
  layers: ArtifactJsonLayer[],
  descend: boolean,
): { value: unknown; resolvedPointer?: string } {
  const segments = parsePointer(pointer);
  let current = root;
  let at = '';
  let descended = false;
  for (let index = 0; index < segments.length; index += 1) {
    const key = segments[index];
    if (typeof current === 'string') {
      const inner = embeddedJson(current);
      if (inner === undefined)
        throw new SessionArtifactError(
          'ARTIFACT_JSON_POINTER_INVALID',
          `${at || '/'} is plain text, not JSON, so it has no "${key}". Stop the pointer at ${at || "''"}.`,
        );
      layers.push(digest('json-text', Buffer.from(current, 'utf8'), at));
      current = inner;
    }
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, key)) {
      const below =
        descend && current && typeof current === 'object' && !/^\d+$/.test(key) ? findDescendants(current, key) : [];
      if (below.length === 1) {
        segments.splice(index, 1, ...below[0]);
        index -= 1;
        descended = true;
        continue;
      }
      const several =
        below.length > 1
          ? ` "${key}" exists below it at ${below
              .slice(0, DESCENT_LISTED_PATHS)
              .map((path) => `${at}${pathText(path)}`)
              .join(', ')}${below.length > DESCENT_LISTED_PATHS ? ', …' : ''}; name one of them.`
          : '';
      throw new SessionArtifactError(
        'ARTIFACT_JSON_POINTER_INVALID',
        `No "${key}" at ${at || '/'}; it is ${describeNode(current)}.${several}`,
      );
    }
    current = (current as Record<string, unknown>)[key];
    at += `/${escapeSegment(key)}`;
  }
  return { value: current, ...(descended ? { resolvedPointer: at } : {}) };
}

/** The pointer of a tool result's single text block, or undefined when the value is not a tool result with one. */
function soleTextBlock(value: unknown): string | undefined {
  if (!isSessionArtifactizedEnvelope(value)) return undefined;
  const blocks = Array.isArray(value.content) ? value.content : [];
  const indexes = blocks.flatMap((block, index) =>
    block &&
    typeof block === 'object' &&
    (block as Record<string, unknown>).type === 'text' &&
    typeof (block as Record<string, unknown>).text === 'string'
      ? [index]
      : [],
  );
  return indexes.length === 1 ? `/content/${indexes[0]}/text` : undefined;
}

/**
 * What a reader sees of a JSON artifact: chunks joined, and the value at the pointer shown as text. Without a pointer
 * a tool result shows its single text block and any other artifact its whole value. A string is shown exactly; a
 * string that holds JSON, an object or an array is shown as indented JSON with embedded JSON strings expanded. On a
 * tool result a pointer starts inside its text block, and from the result's own fields only when it is not found
 * there. The artifact's own hash stays its identity; the view carries the hash of the text shown.
 */
export function readArtifactJsonView(bytes: Buffer, pointer?: string): { text: string; view: ArtifactJsonTextView } {
  const decoded = decodeArtifactJson(bytes, []);
  const textBlock = soleTextBlock(decoded.value);
  const inside = textBlock && pointer !== undefined && !pointer.startsWith(textBlock) ? `${textBlock}${pointer}` : null;
  // Not inside the text block: the pointer may name the tool result's own fields, such as /details. A pointer written
  // too shallow is only searched for once every exact reading has failed.
  const starts = [inside ?? pointer ?? textBlock ?? '', ...(inside !== null && pointer !== undefined ? [pointer] : [])];
  let found: { value: unknown; resolvedPointer?: string; start: string; layers: ArtifactJsonLayer[] } | undefined;
  let firstError: unknown;
  for (const descend of [false, true]) {
    for (const candidate of starts) {
      const candidateLayers = [...decoded.layers];
      try {
        found = {
          ...walk(decoded.value, candidate, candidateLayers, descend),
          start: candidate,
          layers: candidateLayers,
        };
        break;
      } catch (error) {
        if (descend && candidate === starts[0]) firstError = error;
      }
    }
    if (found) break;
  }
  if (!found) throw firstError;
  const { value, start, layers, resolvedPointer } = found;
  const embedded = typeof value === 'string' ? embeddedJson(value) : undefined;
  const text = typeof value === 'string' && embedded === undefined ? value : render(embedded ?? value);
  const selected = Buffer.from(text, 'utf8');
  if (selected.toString('utf8') !== text)
    throw new SessionArtifactError('ARTIFACT_JSON_INVALID', 'Selected text contains invalid Unicode.');
  const layer = digest('json-string', selected, resolvedPointer ?? start);
  return {
    text,
    view: {
      pointer: start,
      ...(resolvedPointer === undefined ? {} : { resolvedPointer }),
      sha256: layer.sha256,
      bytes: layer.bytes,
      layers: [...layers, layer],
      ...(decoded.sourceResultTruncated === undefined ? {} : { sourceResultTruncated: decoded.sourceResultTruncated }),
    },
  };
}
