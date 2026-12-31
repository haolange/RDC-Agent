import { GPU_DISCOVERY_OPERATIONS } from '@shared/constants/gpuDiscoveryOperations';
import { gpuRequestLabel } from '../../lib/toolCategoryLabel';
import { getDetailsRecord } from './workProcessWebPresentation';
import { formatMcpTarget } from './workProcessToolCatalog';
import {
  parsePreview,
  toRecord,
  readNestedValue,
  stringifyPreview,
  isJsonLike,
  isRawPayloadPreview,
  isInternalAddress,
} from './workProcessContentText';
import { compactText } from './workProcessFormat';
import type { Translator } from '../../i18n/messages';

// prettier-ignore
const TARGET_KEYS = [
  'uri', 'ref', 'path', 'title', 'file', 'filePath', 'filepath', 'target', 'pattern', 'query', 'code', 'key',
  'skill_id', 'skillId', 'url', 'spaceId', 'cardId', 'relativePath', 'command', 'cmd', 'cwd', 'glob', 'include',
  'input', 'subject', 'taskId', 'name', 'agent', 'source', 'destination', 'dest', 'from', 'to',
];

const RAW_PAYLOAD_TARGET_KEYS = new Set(['content', 'text', 'body', 'payload']);

const ARTIFACT_KINDS = ['tool-outputs', 'plans', 'investigation', 'surfaces', 'outputs'] as const;

/** A stored artifact is named by the kind of record it is; its address and hash stay in the raw receipt. */
const artifactObject = (argsPreview: string | undefined, t: Translator): string => {
  const kind = /session:\/\/([a-z-]+)\//u.exec(argsPreview ?? '')?.[1];
  const known = ARTIFACT_KINDS.find((candidate) => candidate === kind);
  return known ? t(`chat.artifactObject.${known}`) : '';
};

/** A display target is a name or a scalar argument. Containers stay with the tool diagnostics. */
const targetText = (value: unknown): string => (typeof value === 'object' ? '' : stringifyPreview(value));

function surfaceTarget(args: string | undefined, t: Translator) {
  const components = readNestedValue(toRecord(parsePreview(args)) ?? {}, ['surface', 'components']);
  const titles = Array.isArray(components) ? components.map((value) => toRecord(value)?.title) : [];
  const title = titles.find((value) => typeof value === 'string' && value.trim());
  return typeof title === 'string' ? compactText(title, 120) : components ? t('chat.workspaceChat') : '';
}

const getToolTarget = (toolName: string, argsPreview?: string): string => {
  const mcpTarget = formatMcpTarget(toolName);
  const parsed = parsePreview(argsPreview);
  const record = toRecord(parsed);
  if (!record) {
    const text = targetText(parsed);
    if (mcpTarget) return mcpTarget;
    return isJsonLike(text) || isRawPayloadPreview(text) ? '' : compactText(text, 180);
  }

  const source = targetText(record.source ?? record.from);
  const destination = targetText(record.destination ?? record.dest ?? record.to);
  if (source && destination) return compactText(`${source} -> ${destination}`, 180);
  if (mcpTarget) return mcpTarget;

  for (const key of TARGET_KEYS) {
    const text = targetText(record[key]);
    if (text) return isInternalAddress(text) ? '' : compactText(text, 180);
  }

  const fallback = Object.entries(record)
    .filter(([key]) => !RAW_PAYLOAD_TARGET_KEYS.has(key))
    .map(([, value]) => targetText(value))
    .find((text) => text.length > 0 && text.length < 160);
  return fallback ? compactText(fallback, 180) : '';
};

/** What was looked up. An overview looks up nothing, and the action's own name is not a target. */
function projectMapTarget(args: string | undefined): string {
  const request = toRecord(parsePreview(args));
  const first = (value: unknown) => (Array.isArray(value) ? value[0] : value);
  const facts = [request?.query, request?.entryPoint, request?.passNames, request?.debugFiles, request?.resourceNames];
  return compactText(facts.map((fact) => targetText(first(fact))).find(Boolean) ?? '', 180);
}

export function workToolTarget(toolName: string, args: string | undefined, t: Translator, result?: unknown): string {
  if (toolName === 'gpu') {
    const request = toRecord(parsePreview(args));
    const kind = toRecord(request?.discovery)?.kind;
    if (kind === 'search' || kind === 'describe' || kind === 'list')
      return gpuRequestLabel(GPU_DISCOVERY_OPERATIONS[kind], t);
    const details = getDetailsRecord(toRecord(result));
    const operation = request?.operation ?? request?.action ?? details?.operation ?? details?.action;
    return typeof operation === 'string' ? gpuRequestLabel(operation, t) : t('chat.toolDisplay.gpu.category');
  }
  if (toolName === 'tool_script')
    return compactText(targetText(toRecord(parsePreview(args))?.description), 180) || getToolTarget(toolName, args);
  if (toolName === 'project_map') return projectMapTarget(args);
  if (toolName === 'present_ui') return surfaceTarget(args, t) || getToolTarget(toolName, args);
  if (toolName === 'artifact_read') return artifactObject(args, t) || getToolTarget(toolName, args);
  return getToolTarget(toolName, args);
}
