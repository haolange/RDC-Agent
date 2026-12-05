import { createContext } from 'react';
import { parseInvestigationRecordLink } from '@shared/types/renderdocInvestigation';

/** Minimal hast shapes a paragraph's node carries; react-markdown keeps its own typings internal. */
interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

export interface LoneRecordLink {
  href: string;
  record: { artifactId: string; contentHash: string };
  label: string;
}

const textOf = (node: HastNode): string =>
  node.type === 'text' ? (node.value ?? '') : (node.children ?? []).map(textOf).join('');

/**
 * The record link a paragraph consists of, alone: one `a` to a versioned investigation record and nothing else but
 * whitespace. A link inside a sentence stays a chip, so this answers null for it.
 */
export function loneRecordLink(node: unknown): LoneRecordLink | null {
  const children = (node as HastNode | undefined)?.children;
  if (!children) return null;
  const meaningful = children.filter((child) => !(child.type === 'text' && !child.value?.trim()));
  const [link] = meaningful;
  if (meaningful.length !== 1 || link?.type !== 'element' || link.tagName !== 'a') return null;
  const href = link.properties?.href;
  if (typeof href !== 'string') return null;
  const record = parseInvestigationRecordLink(href);
  return record ? { href, record, label: textOf(link).trim() } : null;
}

/**
 * Whether paragraphs here may become record cards: a finished, interactive answer. It travels by context rather than
 * through the component map, so the end of a stream re-renders paragraphs in place instead of remounting every block.
 */
export const MarkdownCardScope = createContext(false);
