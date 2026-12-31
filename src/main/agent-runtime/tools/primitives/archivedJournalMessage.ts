import { SessionArtifactError, ARTIFACT_TOOL_PAGE_BYTES } from '../../../sessions/artifacts/sessionArtifactContract';
import { readCompactionAuthorityJournal } from '../../context/CompactionAuthoritySource';
import { withoutNestedExchanges } from '../../../runtime/nestedToolExchanges';
import type { AgentMessage, Message, ToolResultMessage } from '../../core/types';

/** The URI a compaction checkpoint writes its verified original journal to. */
const COMPACTION_AUTHORITY_URI = /^session:\/\/tool-outputs\/compaction-authority\/[a-z0-9]+\.json$/u;

export interface ArchivedJournalMessage {
  index: number;
  total: number;
  /** Text blocks were shortened to fit one page; the archive keeps them whole. */
  truncated: boolean;
  message: AgentMessage;
}

const shorten = (text: string, share: number): string =>
  text.length > share ? `${text.slice(0, share)}…[truncated: ${share} of ${text.length} chars shown]` : text;

/** Shorten each text block to an equal share of the page, marking what was left out instead of dropping it silently. */
function fitToPage(message: AgentMessage): { message: AgentMessage; truncated: boolean } {
  if (Buffer.byteLength(JSON.stringify(message)) <= ARTIFACT_TOOL_PAGE_BYTES) return { message, truncated: false };
  if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'toolResult')
    throw new SessionArtifactError('ARTIFACT_TOO_LARGE', `journal message of role ${message.role} exceeds one page.`);
  const typed = message as Message;
  if (typeof typed.content === 'string')
    return { message: { ...typed, content: shorten(typed.content, ARTIFACT_TOOL_PAGE_BYTES / 2) }, truncated: true };
  const textBlocks = typed.content.filter((block) => block.type === 'text').length;
  const share = Math.floor(ARTIFACT_TOOL_PAGE_BYTES / 2 / Math.max(1, textBlocks));
  const content = typed.content.map((block) =>
    block.type === 'text' ? { ...block, text: shorten(block.text, share) } : block,
  );
  return { message: { ...typed, content } as Message, truncated: true };
}

/**
 * One message of a compaction checkpoint's original journal, by the canonical #N its summary, host facts and media
 * index cite. The whole chain of checkpoint segments is verified by hash before any message is returned; images in it
 * are already references that `artifact_read` opens by URI and hash.
 */
export async function readArchivedJournalMessage(
  sessionId: string,
  uri: string,
  expectedHash: string | undefined,
  index: number,
): Promise<ArchivedJournalMessage> {
  if (!COMPACTION_AUTHORITY_URI.test(uri))
    throw new SessionArtifactError(
      'ARTIFACT_REQUEST_UNAVAILABLE',
      'journalMessage reads only a compaction checkpoint source (session://tool-outputs/compaction-authority/<id>.json).',
    );
  if (!expectedHash)
    throw new SessionArtifactError('ARTIFACT_HASH_REQUIRED', 'journalMessage requires the checkpoint expectedHash.');
  const journal = await readCompactionAuthorityJournal(sessionId, uri, expectedHash.replace(/^sha256:/u, ''));
  const message = journal[index];
  if (!message)
    throw new SessionArtifactError(
      'ARTIFACT_REQUEST_UNAVAILABLE',
      `journalMessage ${index} is outside this checkpoint, which holds messages #0..#${journal.length - 1}.`,
    );
  return {
    index,
    total: journal.length,
    ...fitToPage(message.role === 'toolResult' ? withoutNestedExchanges(message as ToolResultMessage) : message),
  };
}
