/** A fence that opens a top-level code block: up to three spaces, then three or more backticks or tildes. */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;
const MATH_FENCE = /^ {0,3}\$\$/;
const LIST_ITEM = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
/** A streamed last line that may still grow into a list marker, such as `1` before its `.` arrives. */
const LIST_MARKER_PREFIX = /^ {0,3}(?:[-+*]|\d{1,9}[.)]?)$/;
/** Footnotes and reference definitions resolve across the whole document, so a split would orphan their uses. */
const DOCUMENT_SCOPED = /\[\^|^ {0,3}\[[^\]]+\]:/m;

type OpenBlock = { kind: 'fence'; marker: string } | { kind: 'math' } | null;

function openedBlock(line: string): OpenBlock {
  const fence = FENCE_OPEN.exec(line);
  // A backtick fence's info string cannot contain backticks; such a line is inline code, not a fence.
  if (fence && !(fence[1].startsWith('`') && fence[2].includes('`'))) return { kind: 'fence', marker: fence[1] };
  if (MATH_FENCE.test(line)) {
    const rest = line.trim().slice(2);
    return rest.trimEnd().endsWith('$$') ? null : { kind: 'math' };
  }
  return null;
}

function closesBlock(block: NonNullable<OpenBlock>, line: string): boolean {
  if (block.kind === 'math') return line.trimEnd().endsWith('$$');
  const close = FENCE_CLOSE.exec(line)?.[1];
  return Boolean(close && close[0] === block.marker[0] && close.length >= block.marker.length);
}

const STREAMING_LIST_SPLIT_LINES = 24;

export interface SplitMarkdownOptions {
  /** During streaming, keep chunk size bounded instead of falling back to one whole-document parse on footnotes or long loose lists. */
  streaming?: boolean;
}

/**
 * Splits Markdown into top-level blocks that each parse on their own to what they produce inside the whole document,
 * so a streaming answer re-parses only its last block. A boundary is a blank line outside any fenced code or display
 * math whose next line starts at column 0 and is not a list item: that line ends every open container, so nothing
 * before it can change how it parses. The boundary is confirmed only once that next line's start can no longer become a list
 * marker, which keeps every finished block's text unchanged while the answer grows. Completed documents with footnotes
 * or reference definitions stay one block for exact cross-block resolution.
 */
export function splitMarkdownBlocks(source: string, options: SplitMarkdownOptions = {}): string[] {
  const streaming = Boolean(options.streaming);
  if (!streaming && DOCUMENT_SCOPED.test(source)) return [source];
  const lines = source.split('\n');
  const blocks: string[] = [];
  let start = 0;
  let open: OpenBlock = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? '';
    if (open) {
      if (closesBlock(open, line)) open = null;
      continue;
    }
    open = openedBlock(line);
    if (open || line.trim() !== '') continue;
    let next = index + 1;
    while (next < lines.length && (lines[next] ?? '').trim() === '') next++;
    const following = lines[next];
    if (following === undefined || (next === lines.length - 1 && LIST_MARKER_PREFIX.test(following))) break;
    if (/^[ \t]/.test(following)) continue;
    if (LIST_ITEM.test(following) && (!streaming || index - start < STREAMING_LIST_SPLIT_LINES)) continue;
    blocks.push(lines.slice(start, next).join('\n'));
    start = next;
    index = next - 1;
  }
  blocks.push(lines.slice(start).join('\n'));
  return blocks;
}
