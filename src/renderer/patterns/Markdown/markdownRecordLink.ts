import { createContext, type ReactNode } from 'react';
import { parseInvestigationRecordLink } from '@shared/types/renderdocInvestigation';
import { toolImageUriHash } from '@shared/types/sessionArtifact';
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
export const MarkdownCardScope = createContext<readonly AnswerPair[] | null>(null);

type AnswerImage = { label: string; uri: string; expectedHash: string };
export type AnswerPair = { before: AnswerImage; after: AnswerImage };

function answerImage(label: string, uri: string): AnswerImage | null {
  const hash = toolImageUriHash(uri);
  return hash && label && !label.includes('session://') ? { label, uri, expectedHash: 'sha256:' + hash } : null;
}

/** Only an entire paragraph of two named, content-addressed images. Prose and code stay Markdown. */
export function answerImagePair(source: string): AnswerPair | null {
  const match =
    /^ {0,3}!?\[([^\]\[\n]+)\]\(([^()\s]+)\)(?:[ \t]*[·|][ \t]*|\s+)!?\[([^\]\[\n]+)\]\(([^()\s]+)\)\s*$/u.exec(source);
  if (!match) return null;
  const before = answerImage(match[1].trim(), match[2]);
  const after = answerImage(match[3].trim(), match[4]);
  return before && after && before.uri !== after.uri ? { before, after } : null;
}

/**
 * The host appends a versioned record paragraph. A trailing, unversioned caption pointing to that
 * same record would render as dead text directly above it. Keep the longer label on the verified
 * link, never infer a destination from an unversioned link alone.
 */
export function combineRecordCaptions(blocks: { source: string }[]): void {
  for (let i = 1; i < blocks.length; i++) {
    const link = /^\[([^\[\]\n]+)\]\((session:\/\/investigation\/records\/[^\s()]+)\)$/u.exec(blocks[i].source.trim());
    if (!link || !parseInvestigationRecordLink(link[2])) continue;
    const previous = blocks[i - 1];
    const caption = /(?<=[。.!！?？])[ \t]*\[([^\[\]\n]+)\]\(([^\s()]+)\)\s*$/u.exec(previous.source);
    if (!caption || !caption[1].endsWith(link[1]) || caption[2] !== link[2].split('#')[0]) continue;
    previous.source = previous.source.slice(0, caption.index);
    blocks[i].source = '[' + caption[1] + '](' + link[2] + ')';
  }
}

/**
 * Source offset through which paragraphs may become chat surfaces. This preserves the timing when references make
 * several complete Markdown blocks share the same parser input with its streaming tail.
 */
export const MarkdownSurfaceScope = createContext(0);

/**
 * How an answer draws Markdown nested inside it, such as a chat surface's prose: links stay chips, and nothing nested
 * becomes a card or a surface of its own. The answer's renderer provides it, so nested content needs no import back.
 */
export const MarkdownNestedRenderer = createContext<((markdown: string) => ReactNode) | null>(null);
