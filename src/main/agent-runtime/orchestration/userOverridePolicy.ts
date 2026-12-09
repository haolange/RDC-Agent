import { AppError } from '@shared/errors/appError';
import { conversationTurnIds } from '@shared/conversation/conversationTurnIds';
import type { ConversationMessage } from '@shared/types/conversation';
import type { TurnCompletionDeclaration } from './TurnCoordinator';

export function isUserRequestedPartialDelivery(declaration: TurnCompletionDeclaration | null | undefined): boolean {
  return (
    !!declaration?.userOverride?.verifiedUserMessage &&
    (declaration.disposition === 'partial' || declaration.disposition === 'blocked')
  );
}

export interface EligibleUserOverrideMessage {
  userMessageId: string;
  excerpt: string;
  content: string;
  createdAt: number;
}

const MAX_WAIVED_CHECKS = 32;
const MAX_WAIVED_CHECK_LENGTH = 200;

/**
 * Security, sandbox, integrity, permission, and host boundary checks form a non-waivable floor: even explicit user
 * stop instructions cannot waive or skip them.
 */
const NON_WAIVABLE_SECURITY_PREFIX =
  /^(?:security|sandbox|permission|approval|secret|redact|hash|integrity|receipt|signature|path_boundary|host_boundary|access_control|access_ceiling|policy_ceiling|capture_lease|shell_boundary)(?:[:._-]|$)/i;
const NON_WAIVABLE_SECURITY_TERM =
  /\b(?:security|sandbox|secret|redaction|sha256|hash_mismatch|tamper|bypass|permission_mode|host_boundary|path_boundary|access_ceiling)\b/i;
const NON_WAIVABLE_ERROR_CODES = new Set([
  'STORAGE_CORRUPT',
  'STORAGE_SCHEMA',
  'HOOK_DENIED',
  'INVESTIGATION_HASH_MISMATCH',
  'INVESTIGATION_SESSION_DENIED',
]);

function clipExcerpt(text: string, maxChars = 160): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars)}…` : normalized;
}

export function isHumanUserMessage(message: ConversationMessage): boolean {
  if (message.role !== 'user' || !message.content.trim() || message.planReference?.intent === 'execute') return false;
  if (message.inputSource) return message.inputSource === 'person';
  if (!message.requestId || !message.requestFingerprint) return false;
  const ids = conversationTurnIds(message.requestId);
  return message.id === ids.userMessageId && message.turnId === ids.turnId;
}

/**
 * Only human-authored user messages on the active visible branch created strictly after the active approved plan's
 * `approvedAt` timestamp may authorize `userOverride` closing.
 */
export function listEligibleUserOverrideMessages(input: {
  history: readonly ConversationMessage[];
  currentUserMessage: ConversationMessage;
  visibleTurnIds: ReadonlySet<string>;
  approvedAt: number | null | undefined;
}): EligibleUserOverrideMessage[] {
  const { approvedAt } = input;
  if (typeof approvedAt !== 'number' || !Number.isFinite(approvedAt) || approvedAt <= 0) return [];
  const candidates = [...input.history, input.currentUserMessage];
  const seenIds = new Set<string>();
  const eligible: EligibleUserOverrideMessage[] = [];
  for (const message of candidates) {
    if (seenIds.has(message.id)) continue;
    seenIds.add(message.id);
    if (!isHumanUserMessage(message)) continue;
    const inBranch = message.turnId === input.currentUserMessage.turnId || input.visibleTurnIds.has(message.turnId);
    if (!inBranch) continue;
    if (message.createdAt <= approvedAt) continue;
    eligible.push({
      userMessageId: message.id,
      excerpt: clipExcerpt(message.content),
      content: message.content,
      createdAt: message.createdAt,
    });
  }
  return eligible;
}

export function isNonWaivableSecurityCheck(check: string): boolean {
  const normalized = check.trim();
  return (
    NON_WAIVABLE_ERROR_CODES.has(normalized.toUpperCase()) ||
    NON_WAIVABLE_SECURITY_PREFIX.test(normalized) ||
    NON_WAIVABLE_SECURITY_TERM.test(normalized)
  );
}

/** Validates userOverride.waivedChecks and rejects any check on the security/sandbox/integrity floor. */
export function assertWaivableChecks(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new AppError('TURN_COMPLETION_INVALID', 'userOverride.waivedChecks must be an array of check identifiers.');
  }
  if (raw.length > MAX_WAIVED_CHECKS) {
    throw new AppError(
      'TURN_COMPLETION_INVALID',
      `userOverride.waivedChecks cannot list more than ${MAX_WAIVED_CHECKS} items.`,
    );
  }
  const seen = new Set<string>();
  const waived: string[] = [];
  for (const entry of raw) {
    const check = typeof entry === 'string' ? entry.trim() : '';
    if (!check || check.length > MAX_WAIVED_CHECK_LENGTH) {
      throw new AppError(
        'TURN_COMPLETION_INVALID',
        `Each entry in userOverride.waivedChecks must be 1-${MAX_WAIVED_CHECK_LENGTH} characters.`,
      );
    }
    if (isNonWaivableSecurityCheck(check)) {
      throw new AppError(
        'TURN_COMPLETION_INVALID',
        `Check "${check}" belongs to the non-waivable security, sandbox, or integrity floor and cannot be waived.`,
      );
    }
    if (!seen.has(check)) {
      seen.add(check);
      waived.push(check);
    }
  }
  return waived.length ? waived : undefined;
}
