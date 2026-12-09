import { CONTEXT_NODE_PREVIEW_CHARS } from '@shared/types/contextComposition';
import { estimateImageTokens, imageDimensionsFromBase64 } from '../../runtime/imageTokens';
import { readableToolName } from '../agent/mcpToolNames';
import type { CompositionDraft } from './contextCompositionDraft';
import type { UserMessageHostOrigin } from '../core/types';

/** A content block as a stored request carries it: images keep either their data or, redacted, its length and dimensions. */
export type CompositionBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text?: string }
  | { type: 'toolCall'; id: string; name: string; arguments: unknown }
  | { type: 'image'; mimeType: string; data?: string; byteLength?: number; width?: number; height?: number };

export type CompositionMessage =
  | {
      role: 'user';
      content: string | CompositionBlock[];
      derivedContext?: unknown;
      hostOrigin?: UserMessageHostOrigin;
    }
  | { role: 'assistant'; content: CompositionBlock[] }
  | {
      role: 'toolResult';
      toolCallId: string;
      toolName: string;
      content: CompositionBlock[];
      details?: { artifactized?: boolean; bytes?: number };
    };

export interface ConversationDrafts {
  /** The compaction summary, if any, then the turns in order. */
  items: CompositionDraft[];
  /** The host's request-local facts, which belong to the runtime context. */
  requestTail: CompositionDraft[];
}

type CountText = (text: string) => number;
type ImageBlock = Extract<CompositionBlock, { type: 'image' }>;

const TURN_NAME_CHARS = 80;

function textOf(content: string | CompositionBlock[]): string {
  if (typeof content === 'string') return content;
  return content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

function imagesOf(content: string | CompositionBlock[]): ImageBlock[] {
  return typeof content === 'string' ? [] : content.filter((block): block is ImageBlock => block.type === 'image');
}

function textDraft(
  id: string,
  kind: CompositionDraft['kind'],
  text: string,
  countText: CountText,
  extra: Partial<CompositionDraft> = {},
): CompositionDraft {
  return {
    id,
    kind,
    category: 'conversation',
    own: countText(text),
    text,
    preview: text.slice(0, CONTEXT_NODE_PREVIEW_CHARS),
    ...(text.length > CONTEXT_NODE_PREVIEW_CHARS ? { hasMore: true } : {}),
    ...extra,
  };
}

function imageDraft(id: string, block: ImageBlock): CompositionDraft {
  const base64Length = block.data?.length ?? block.byteLength ?? 0;
  const dimensions =
    block.data !== undefined
      ? imageDimensionsFromBase64(block.mimeType, block.data)
      : block.width !== undefined && block.height !== undefined
        ? { width: block.width, height: block.height }
        : null;
  return {
    id,
    kind: 'image',
    category: 'conversation',
    own: estimateImageTokens(dimensions),
    image: { mimeType: block.mimeType, bytes: Math.floor(base64Length * 0.75), ...dimensions },
  };
}

function assistantDrafts(id: string, content: CompositionBlock[], countText: CountText): CompositionDraft[] {
  return content.flatMap((block, index): CompositionDraft[] => {
    const blockId = `${id}/b${index}`;
    if (block.type === 'text') return block.text ? [textDraft(blockId, 'assistant-text', block.text, countText)] : [];
    if (block.type === 'thinking') return block.text ? [textDraft(blockId, 'thinking', block.text, countText)] : [];
    if (block.type === 'toolCall') {
      const args = JSON.stringify(block.arguments, null, 2);
      return [
        {
          ...textDraft(blockId, 'tool-call', args, countText, { name: readableToolName(block.name) }),
          own: countText(block.name + JSON.stringify(block.arguments)),
        },
      ];
    }
    return [imageDraft(blockId, block)];
  });
}

/**
 * One message as composition rows, counted once: a turn's requests resend its history, so a message's piece is kept
 * by its content and placed again at each request. Row ids are relative to the message (`''`, `/b0`, `/i1`) until
 * `composeConversation` places them.
 */
export type MessagePiece =
  | { kind: 'summary' | 'request-tail'; draft: CompositionDraft }
  | { kind: 'tool-images'; images: CompositionDraft[] }
  | { kind: 'user'; turnName?: string; drafts: CompositionDraft[] }
  | { kind: 'assistant'; drafts: CompositionDraft[] }
  | { kind: 'tool-result'; draft: CompositionDraft };

/** The first line of the user message that opens a turn, which names the turn. */
function turnNameOf(text: string): string | undefined {
  const firstLine = text
    .split('\n')
    .find((line) => line.trim())
    ?.trim();
  return firstLine ? firstLine.slice(0, TURN_NAME_CHARS) : undefined;
}

/**
 * The compaction summary is marked by `derivedContext`, the request tail and the tool-image bridge by `hostOrigin`, so
 * no message is classified by its text.
 */
export function messagePiece(message: CompositionMessage, countText: CountText): MessagePiece {
  if (message.role === 'user' && message.derivedContext !== undefined) {
    return { kind: 'summary', draft: textDraft('', 'summary', textOf(message.content), countText) };
  }
  if (message.role === 'user' && message.hostOrigin === 'request-tail') {
    const draft = textDraft('', 'request-tail', textOf(message.content), countText);
    return { kind: 'request-tail', draft: { ...draft, category: 'runtime_context' } };
  }
  if (message.role === 'user' && message.hostOrigin === 'tool-images') {
    return { kind: 'tool-images', images: imagesOf(message.content).map((block, at) => imageDraft(`/i${at}`, block)) };
  }
  if (message.role === 'user') {
    const text = textOf(message.content);
    const images = imagesOf(message.content).map((block, at) => imageDraft(`/i${at}`, block));
    const turnName = turnNameOf(text);
    return {
      kind: 'user',
      ...(turnName ? { turnName } : {}),
      drafts: [...(text ? [textDraft('', 'user-message', text, countText)] : []), ...images],
    };
  }
  if (message.role === 'assistant')
    return { kind: 'assistant', drafts: assistantDrafts('', message.content, countText) };
  const offloaded = message.details?.artifactized === true ? message.details.bytes : undefined;
  const images = imagesOf(message.content).map((block, at) => imageDraft(`/i${at}`, block));
  return {
    kind: 'tool-result',
    draft: textDraft('', 'tool-result', textOf(message.content), countText, {
      name: readableToolName(message.toolName),
      ...(offloaded !== undefined ? { offloadedBytes: offloaded } : {}),
      ...(images.length ? { children: images } : {}),
    }),
  };
}

/** A piece's row at its place in this request: a fresh row, so placing it never changes the kept piece. */
function placed(draft: CompositionDraft, messageId: string): CompositionDraft {
  return {
    ...draft,
    id: `${messageId}${draft.id}`,
    ...(draft.children ? { children: draft.children.map((child) => placed(child, messageId)) } : {}),
  };
}

/** A turn row: its messages in order, named by the start of the user message that opened it. */
function newTurn(index: number, name: string | undefined): CompositionDraft {
  return {
    id: `conversation/turn${index}`,
    kind: 'turn',
    category: 'conversation',
    turn: index,
    own: 0,
    ...(name ? { name } : {}),
    children: [],
  };
}

/** The request's messages as composition rows. A turn starts at each user message; bridged images join the tool result just before them. */
export function composeConversation(pieces: readonly MessagePiece[]): ConversationDrafts {
  const items: CompositionDraft[] = [];
  const requestTail: CompositionDraft[] = [];
  let turn: CompositionDraft | null = null;
  let lastToolResult: CompositionDraft | null = null;
  const turnCount = () => items.filter((item) => item.kind === 'turn').length;
  const currentTurn = (): CompositionDraft => {
    if (turn) return turn;
    turn = newTurn(turnCount() + 1, undefined);
    items.push(turn);
    return turn;
  };
  pieces.forEach((piece, index) => {
    const id = `conversation/m${index}`;
    if (piece.kind === 'summary') {
      items.push(placed(piece.draft, id));
    } else if (piece.kind === 'request-tail') {
      requestTail.push(placed(piece.draft, id));
    } else if (piece.kind === 'tool-images') {
      const images = piece.images.map((image) => placed(image, id));
      if (lastToolResult) lastToolResult.children = [...(lastToolResult.children ?? []), ...images];
      else currentTurn().children!.push(...images);
    } else if (piece.kind === 'user') {
      turn = newTurn(turnCount() + 1, piece.turnName);
      lastToolResult = null;
      items.push(turn);
      turn.children!.push(...piece.drafts.map((draft) => placed(draft, id)));
    } else if (piece.kind === 'assistant') {
      currentTurn().children!.push(...piece.drafts.map((draft) => placed(draft, id)));
    } else {
      lastToolResult = placed(piece.draft, id);
      currentTurn().children!.push(lastToolResult);
    }
  });
  for (const item of items) if (item.kind === 'turn') item.count = item.children?.length ?? 0;
  return { items, requestTail };
}
