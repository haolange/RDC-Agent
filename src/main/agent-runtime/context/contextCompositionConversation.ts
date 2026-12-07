import { CONTEXT_NODE_PREVIEW_CHARS } from '@shared/types/contextComposition';
import { estimateImageTokens, imageDimensionsFromBase64 } from '../../runtime/imageTokens';
import { readableToolName } from '../agent/mcpToolNames';
import type { CompositionDraft } from './contextCompositionDraft';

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
      hostOrigin?: 'request-tail' | 'tool-images';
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

/** A turn row: its messages in order, named by the start of the user message that opened it. */
function newTurn(index: number, opening: string | undefined): CompositionDraft {
  const firstLine = opening
    ?.split('\n')
    .find((line) => line.trim())
    ?.trim();
  return {
    id: `conversation/turn${index}`,
    kind: 'turn',
    category: 'conversation',
    turn: index,
    own: 0,
    ...(firstLine ? { name: firstLine.slice(0, TURN_NAME_CHARS) } : {}),
    children: [],
  };
}

/**
 * The request's messages as composition rows. A turn starts at each user message; the compaction summary is marked by
 * `derivedContext`, the request tail and the tool-image bridge by `hostOrigin`, so no message is classified by its
 * text. Bridged images join the tool result just before them.
 */
export function composeConversation(messages: readonly CompositionMessage[], countText: CountText): ConversationDrafts {
  const items: CompositionDraft[] = [];
  const requestTail: CompositionDraft[] = [];
  let turn: CompositionDraft | null = null;
  let lastToolResult: CompositionDraft | null = null;
  const currentTurn = (): CompositionDraft => {
    if (turn) return turn;
    turn = newTurn(items.filter((item) => item.kind === 'turn').length + 1, undefined);
    items.push(turn);
    return turn;
  };
  messages.forEach((message, index) => {
    const id = `conversation/m${index}`;
    if (message.role === 'user' && message.derivedContext !== undefined) {
      items.push(textDraft(id, 'summary', textOf(message.content), countText));
    } else if (message.role === 'user' && message.hostOrigin === 'request-tail') {
      requestTail.push({
        ...textDraft(id, 'request-tail', textOf(message.content), countText),
        category: 'runtime_context',
      });
    } else if (message.role === 'user' && message.hostOrigin === 'tool-images') {
      const images = imagesOf(message.content).map((block, at) => imageDraft(`${id}/i${at}`, block));
      if (lastToolResult) lastToolResult.children = [...(lastToolResult.children ?? []), ...images];
      else currentTurn().children!.push(...images);
    } else if (message.role === 'user') {
      const text = textOf(message.content);
      turn = newTurn(items.filter((item) => item.kind === 'turn').length + 1, text);
      lastToolResult = null;
      items.push(turn);
      if (text) turn.children!.push(textDraft(id, 'user-message', text, countText));
      turn.children!.push(...imagesOf(message.content).map((block, at) => imageDraft(`${id}/i${at}`, block)));
    } else if (message.role === 'assistant') {
      currentTurn().children!.push(...assistantDrafts(id, message.content, countText));
    } else {
      const offloaded = message.details?.artifactized === true ? message.details.bytes : undefined;
      const images = imagesOf(message.content).map((block, at) => imageDraft(`${id}/i${at}`, block));
      lastToolResult = textDraft(id, 'tool-result', textOf(message.content), countText, {
        name: readableToolName(message.toolName),
        ...(offloaded !== undefined ? { offloadedBytes: offloaded } : {}),
        ...(images.length ? { children: images } : {}),
      });
      currentTurn().children!.push(lastToolResult);
    }
  });
  for (const item of items) if (item.kind === 'turn') item.count = item.children?.length ?? 0;
  return { items, requestTail };
}
