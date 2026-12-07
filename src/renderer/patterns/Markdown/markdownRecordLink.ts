import { createContext, type ReactNode } from 'react';
import { parseInvestigationRecordLink } from '@shared/types/renderdocInvestigation';
import { parseSurfaceLink } from '@shared/types/surface';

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

/** The one link a paragraph consists of, with nothing else but whitespace. */
function loneLink(node: unknown): { href: string; label: string } | null {
  const children = (node as HastNode | undefined)?.children;
  if (!children) return null;
  const meaningful = children.filter((child) => !(child.type === 'text' && !child.value?.trim()));
  const [link] = meaningful;
  if (meaningful.length !== 1 || link?.type !== 'element' || link.tagName !== 'a') return null;
  const href = link.properties?.href;
  return typeof href === 'string' ? { href, label: textOf(link).trim() } : null;
}

/**
 * The record link a paragraph consists of, alone: one `a` to a versioned investigation record and nothing else but
 * whitespace. A link inside a sentence stays a chip, so this answers null for it.
 */
export function loneRecordLink(node: unknown): LoneRecordLink | null {
  const link = loneLink(node);
  const record = link ? parseInvestigationRecordLink(link.href) : null;
  return link && record ? { ...link, record } : null;
}

/** The chat surface link a paragraph consists of, alone; the answer shows the surface in that paragraph's place. */
export function loneSurfaceLink(node: unknown): { href: string; label: string } | null {
  const link = loneLink(node);
  return link && parseSurfaceLink(link.href) ? link : null;
}

/**
 * Whether paragraphs here may become record cards: a finished, interactive answer. It travels by context rather than
 * through the component map, so the end of a stream re-renders paragraphs in place instead of remounting every block.
 */
export const MarkdownCardScope = createContext(false);

/**
 * Whether paragraphs of this block may become chat surfaces: an interactive answer's block that is complete, so a
 * surface appears while the answer still streams, as soon as the paragraph after its link begins.
 */
export const MarkdownSurfaceScope = createContext(false);

/**
 * How an answer draws Markdown nested inside it, such as a chat surface's prose: links stay chips, and nothing nested
 * becomes a card or a surface of its own. The answer's renderer provides it, so nested content needs no import back.
 */
export const MarkdownNestedRenderer = createContext<((markdown: string) => ReactNode) | null>(null);
