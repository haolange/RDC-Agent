import { formatBytes } from '../../lib/formatBytes';
import { CATEGORY_LABEL_KEYS } from './contextCategories';
import type { LocalizedTranslator, Translator, TranslationKey } from '../../i18n/messages';
import type { ContextNode } from '@shared/types/contextComposition';

/** Prompt sections main names by id rather than by a heading of their own. */
const SEGMENT_NAME_KEYS: Readonly<Record<string, TranslationKey>> = {
  'runtime:tools': 'contextComposition.segment.tools',
  'runtime:facts': 'contextComposition.segment.facts',
  'runtime:permission': 'contextComposition.segment.permission',
  'runtime:profile-limits': 'contextComposition.segment.profileLimits',
  'runtime:execution-limits': 'contextComposition.segment.executionLimits',
  'runtime:approved-execution-offer': 'contextComposition.segment.approvedOffer',
  'core:file-tool-routing': 'contextComposition.segment.fileToolRouting',
};

const KIND_KEYS: Partial<Record<ContextNode['kind'], TranslationKey>> = {
  'skill-catalog': 'contextComposition.kind.skillCatalog',
  summary: 'contextComposition.kind.summary',
  'user-message': 'contextComposition.kind.userMessage',
  'assistant-text': 'contextComposition.kind.assistantText',
  thinking: 'contextComposition.kind.thinking',
  image: 'contextComposition.kind.image',
  'request-tail': 'contextComposition.kind.requestTail',
};

/**
 * A composition row's name as a person reads it. Built-in tools take the transcript's names; an MCP tool keeps the
 * name its server gave it, so `labelTools` is off under an MCP server.
 */
export function contextNodeLabel(
  node: ContextNode,
  t: Translator,
  toolLabel: (toolName: string) => string,
  labelTools: boolean,
): string {
  const kindKey = KIND_KEYS[node.kind];
  if (kindKey) return t(kindKey);
  switch (node.kind) {
    case 'category':
      return t(CATEGORY_LABEL_KEYS[node.category]);
    case 'segment': {
      const key = node.segmentId ? SEGMENT_NAME_KEYS[node.segmentId] : undefined;
      return key ? t(key) : (node.name ?? node.id);
    }
    case 'tool':
      return labelTools ? toolLabel(node.name ?? node.id) : (node.name ?? node.id);
    case 'tool-call':
      return t('contextComposition.kind.toolCall', { tool: toolLabel(node.name ?? '') });
    case 'tool-result':
      return t('contextComposition.kind.toolResult', { tool: toolLabel(node.name ?? '') });
    case 'turn':
      return t('contextComposition.kind.turn', { turn: node.turn ?? 0 });
    case 'deferred-source':
      return t('contextComposition.deferred.builtin');
    default:
      return node.name ?? node.id;
  }
}

/** What follows a row's name, quieter: a turn's opening words, a summarized tool result's original size, an image's. */
export function contextNodeNote(node: ContextNode, t: LocalizedTranslator): string | null {
  if (node.kind === 'turn') return node.name ?? null;
  if (node.offloadedBytes !== undefined) {
    return t('contextComposition.offloaded', { size: formatBytes(node.offloadedBytes, t.language) });
  }
  if (node.image) {
    const { mimeType, bytes, width, height } = node.image;
    const format = mimeType.replace(/^image\//u, '').toUpperCase();
    // Dimensions first: they, not the file size, decide what the image costs.
    const size = width !== undefined && height !== undefined ? ` · ${width}×${height}` : '';
    return `${format}${size} · ${formatBytes(bytes, t.language)}`;
  }
  return null;
}

/** Tools under an MCP server, sent or deferred, keep the names their server gave them. */
export const keepsToolNames = (node: ContextNode): boolean => node.kind === 'mcp-server';
