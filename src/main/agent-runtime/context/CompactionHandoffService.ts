import { AppError } from '@shared/errors/appError';
import { resolveTurnOutputTokens } from '@shared/utils/contextBudget';
import { assistantMessageText } from '../prompt/AuxiliaryRequest';
import { tokenizerService } from '../core/TokenizerService';
import { executeCompactionHandoff, type CompactionHandoffExecution } from './CompactionHandoffRuntime';
import { parseModelHandoffSections } from './StructuredHandoffBuilder';

/** The least room a handoff needs beside its transcript; below it the source is too large to compact. */
const MIN_OUTPUT_ROOM_TOKENS = 8192;

/** Frozen route, credentials and cancellation are owned by the calling execution. */
export async function generateCompactionSections(input: CompactionHandoffExecution) {
  input.signal?.throwIfAborted();
  const promptTokens = tokenizerService.countMessagesTokens([{ role: 'user', content: input.transcript }]);
  // The same limit as an ordinary reply: a reasoning model's thinking is charged to it before the handoff's text.
  const maxTokens = resolveTurnOutputTokens({
    contextWindowTokens: input.plan.contextWindowTokens,
    maxOutputTokens: input.plan.maxOutputTokens,
    promptTokens,
  });
  if (maxTokens === null || promptTokens + MIN_OUTPUT_ROOM_TOKENS > input.plan.contextWindowTokens) {
    throw new AppError('COMPACTION_SOURCE_TOO_LARGE', 'original evidence exceeds the safe compaction budget.');
  }
  const message = await executeCompactionHandoff({ ...input, maxTokens });
  return { ...parseModelHandoffSections(assistantMessageText(message)), usage: message.usage };
}
