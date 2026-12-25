import {
  type ConversationToolCall,
  type ConversationToolApproval,
  type ConversationToolApprovalStatus,
} from '@shared/types/conversation';
import { isAutomaticToolApproval } from '@shared/utils/toolApproval';
import { AppError } from '@shared/errors/appError';
import { isErrorCode } from '@shared/errors/errorCodes';
import { humanizeError } from '../../i18n/humanizeError';
import { formatToolApprovalReason } from '../../lib/toolApprovalText';
import { type WorkProcessRow, type WorkProcessToolApproval, type WorkProcessRowStatus } from './workProcessTypes';
import {
  normalizeToolName,
  getToolDisplay,
  getToolFamily,
  toolDisplayName,
  formatMcpTarget,
} from './workProcessToolCatalog';
import { createUserInputRow, createPlanReviewShellRow, createPlanReviewRow } from './workProcessDecisionRows';
import {
  parsePreview,
  toRecord,
  readNestedString,
  isJsonLike,
  readNestedValue,
  stringifyPreview,
  isRawPayloadPreview,
  isInternalAddress,
} from './workProcessContentText';
import { unwrapToolContentLayer } from './workProcessToolContent';
import { emptyUnwrappedContent } from './workProcessToolContentShared';
import { extractWebToolPresentation } from './workProcessWebPresentation';
import { formatDurationMs, normalizeWorkProcessText, compactText } from './workProcessFormat';
import { getToolOutcome, toolOutcomeVerb } from './workProcessOutcome';
import type { LocalizedTranslator, Translator } from '../../i18n/messages';

// prettier-ignore
const TARGET_KEYS = [
  'uri', 'ref', 'path', 'title', 'file', 'filePath', 'filepath', 'target', 'pattern', 'query', 'code', 'key',
  'skill_id', 'skillId', 'url', 'spaceId', 'cardId', 'relativePath', 'command', 'cmd', 'cwd', 'glob', 'include',
  'input', 'subject', 'taskId', 'name', 'agent', 'source', 'destination', 'dest', 'from', 'to',
];

const RAW_PAYLOAD_TARGET_KEYS = new Set(['content', 'text', 'body', 'payload']);

/**
 * A settled call's row is derived from the call alone; streaming keeps unchanged calls as the same objects, so their
 * rows (and the preview parsing behind them) are reused across updates. A call still running reads the clock for its
 * duration and is built each time. Rows are shared: consumers derive new rows rather than edit these.
 */
const settledRows = new WeakMap<ConversationToolCall, { t: LocalizedTranslator; row: WorkProcessRow }>();

export const createToolRowForPresentation = (call: ConversationToolCall, t: LocalizedTranslator): WorkProcessRow => {
  if (call.completedAt === undefined) return buildToolRow(call, t);
  const cached = settledRows.get(call);
  if (cached?.t === t) return cached.row;
  const row = buildToolRow(call, t);
  settledRows.set(call, { t, row });
  return row;
};

const buildToolRow = (call: ConversationToolCall, t: LocalizedTranslator): WorkProcessRow => {
  if (normalizeToolName(call.toolName) === 'ask_user') {
    return createUserInputRow(call, t);
  }
  // Working shows the current revision as the plan card; revisions it replaced fold into one compact row.
  if (normalizeToolName(call.toolName) === 'plan_artifact' && call.planReview) {
    const replaced = ['superseded', 'rejected', 'cancelled'].includes(call.planReview.status);
    return replaced ? createPlanReviewShellRow(call, t) : createPlanReviewRow(call, t);
  }
  const display = getToolDisplay(call.toolName);
  const toolName = normalizeToolName(call.toolName);
  const approval = createToolApprovalPresentation(call.approval, t);
  const rawResult = call.error || call.resultPreview;
  const parsedResult = parsePreview(rawResult);
  // The approval card states what is asked; the refusal the call returned meanwhile adds nothing to it.
  const suppressApprovalPreview = Boolean(approval) && isApprovalRequiredResult(parsedResult);
  const status = deriveToolStatus(call, parsedResult);
  // A failure's own text belongs in the caption below the header and the copied receipt.
  const unwrapped =
    suppressApprovalPreview || call.error || toolName === 'turn_complete' || toolName === 'present_ui'
      ? emptyUnwrappedContent()
      : unwrapToolContentLayer(call.toolName, parsedResult, call.resultPreview, call.argsPreview, t);
  const previewLines = unwrapped.previewLines;
  const webPresentation = extractWebToolPresentation(call.toolName, parsedResult, call.argsPreview, status);
  // A failed read or search already says so in its title and on its pill; the HTTP reason stays in the raw receipt.
  const diagnosticCaption =
    status === 'error' && !webPresentation.webPages && !webPresentation.webQuery
      ? extractDiagnosticCaption(
          parsePreview(call.resultPreview) ?? parsedResult,
          call.error || call.resultPreview,
          previewLines,
        ) || undefined
      : undefined;

  const outcome = status === 'complete' ? getToolOutcome(toolName, parsedResult, call.argsPreview) : undefined;
  const diagnostics = [
    { label: t('chat.workProcessArgs'), value: call.argsPreview },
    { label: t('chat.workProcessRawResult'), value: suppressApprovalPreview ? undefined : rawResult },
  ].filter(({ value }) => Boolean(value?.trim()));
  return {
    type: 'tool',
    id: call.id,
    status,
    verb: toolOutcomeVerb(outcome, t) ?? getToolVerb(call.toolName, status, call.approval, t),
    category: t(display.category),
    icon: display.icon,
    groupKind: display.groupKind,
    family: getToolFamily(call.toolName),
    toolName: call.toolName,
    target:
      (toolName === 'present_ui' ? surfaceTarget(call.argsPreview, t) : '') ||
      (normalizeToolName(call.toolName) === 'artifact_read' ? artifactObject(call.argsPreview, t) : '') ||
      getToolTarget(call.toolName, call.argsPreview),
    duration: formatDurationMs(t.language, call.executionStartedAt, call.completedAt),
    startedAt: call.executionStartedAt,
    completedAt: call.completedAt,
    previewLines,
    diagnostics: diagnostics.length ? diagnostics : undefined,
    hasDelegatedReceipt: call.delegatedReceiptAvailable,
    bodyText: unwrapped.bodyText,
    outcome,
    bodyLines: unwrapped.bodyLines,
    previewKind: unwrapped.previewKind,
    commandText: unwrapped.commandText,
    pathChip: unwrapped.pathChip,
    chips: unwrapped.chips,
    diagnosticCaption,
    hookDiagnostics: call.hookDiagnostics,
    approval,
    recovery: runtimeRecoveryLine(call.runtimeRecovery, t),
    imagePreviews: call.imagePreviews,
    ...webPresentation,
  };
};

/** The host's recovery as one sentence: rebuilt, or not rebuilt and who can make it usable again. */
const runtimeRecoveryLine = (
  recovery: ConversationToolCall['runtimeRecovery'],
  t: Translator,
): Extract<WorkProcessRow, { type: 'tool' }>['recovery'] => {
  if (!recovery) return undefined;
  if (recovery.status === 'rebuilt') return { text: t('chat.runtimeRecovery.rebuilt'), tone: 'success' };
  const reason = humanizeError(recovery.code, t, 'control.replay.recoveryFailed');
  return {
    text: t(recovery.exit === 'restart' ? 'chat.runtimeRecovery.restart' : 'chat.runtimeRecovery.askUser', { reason }),
    tone: 'warning',
  };
};

/** Prefer a short human-readable failure line over the full tool JSON envelope. */
export const extractDiagnosticCaption = (parsedResult: unknown, raw?: string, previewLines: string[] = []): string => {
  const record = toRecord(parsedResult);
  const fromNested = record
    ? readNestedString(record, ['error', 'message']) ||
      readNestedString(record, ['message']) ||
      readNestedString(record, ['data', 'error', 'message'])
    : '';
  const candidates = [fromNested, ...previewLines, typeof parsedResult === 'string' ? parsedResult : '', raw ?? '']
    .map((value) => normalizeWorkProcessText(value).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .filter((value) => !isJsonLike(value) && !/^\{?\s*"?ok"?\s*:/i.test(value));

  const caption = candidates[0] ?? '';
  if (!caption) return '';
  const firstLine =
    caption
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? caption;
  return compactText(withoutMachinePrefix(firstLine), 160);
};

/**
 * Runtime failures are written for the model: an error code, the tool in brackets and a field path lead the reason.
 * The surface keeps only the reason; the full text stays in the raw receipt.
 */
const MACHINE_PREFIX = /^(?:[A-Z][A-Z0-9_]{2,}:|\[[^\]\n]+\]|[A-Za-z_][\w-]*(?:\.[\w-]+|\[\d+\])+:)\s*/u;
const withoutMachinePrefix = (line: string): string => {
  let rest = line;
  for (let previous = ''; previous !== rest;) {
    previous = rest;
    rest = rest.replace(MACHINE_PREFIX, '');
  }
  return rest.trim() || line;
};

const APPROVAL_RISK_KEYS = {
  low: 'chat.workProcessRiskLow',
  medium: 'chat.workProcessRiskMedium',
  high: 'chat.workProcessRiskHigh',
} as const;

const APPROVAL_REVIEW_META_KEYS = {
  rule: 'chat.workProcessRuleReview',
  model: 'chat.workProcessModelReview',
} as const;

const APPROVAL_STATUS_VERBS = {
  rule: {
    pending: 'chat.workProcessRulePending',
    approved: 'chat.workProcessRuleApproved',
    rejected: 'chat.workProcessRuleRejected',
  },
  model: {
    pending: 'chat.workProcessModelPending',
    approved: 'chat.workProcessModelApproved',
    rejected: 'chat.workProcessModelRejected',
  },
  auto: {
    pending: 'chat.workProcessAutoReviewPending',
    approved: 'chat.workProcessAutoReviewApproved',
    rejected: 'chat.workProcessAutoReviewRejected',
  },
  manual: {
    pending: 'chat.workProcessApprovalPending',
    approved: 'chat.workProcessApprovalApproved',
    rejected: 'chat.workProcessApprovalRejected',
  },
} as const;

const createToolApprovalPresentation = (
  approval: ConversationToolApproval | undefined,
  t: Translator,
): WorkProcessToolApproval | undefined => {
  if (!approval) return undefined;
  const isAutoReview = isAutomaticToolApproval(approval);
  const reason = formatToolApprovalReason(approval.reason, t);
  const answer = formatToolApprovalReason(approval.answer, t);
  const messageSource =
    approval.status === 'approved'
      ? isGenericDecisionText(answer)
        ? ''
        : answer
      : (isGenericDecisionText(answer) ? reason : answer) || reason;
  const message =
    approval.status === 'cancelled' && approval.errorCode === 'PERMISSION_MODE_CHANGED'
      ? t('chat.workProcessApprovalModeChangedMessage')
      : (isAutoReview ? autoReviewRefusal(approval, t) : escalationMessage(approval, t)) ||
        compactText(messageSource || fallbackApprovalMessage(approval.status, t), 300);
  const riskKey =
    approval.risk && approval.risk in APPROVAL_RISK_KEYS
      ? APPROVAL_RISK_KEYS[approval.risk as keyof typeof APPROVAL_RISK_KEYS]
      : undefined;
  const reviewMetaKey =
    approval.reviewMethod && approval.reviewMethod in APPROVAL_REVIEW_META_KEYS
      ? APPROVAL_REVIEW_META_KEYS[approval.reviewMethod as keyof typeof APPROVAL_REVIEW_META_KEYS]
      : 'chat.workProcessAutoReviewMeta';
  const metaLines = [
    approval.risk ? (riskKey ? t(riskKey) : t('chat.approvalRisk', { risk: approval.risk })) : '',
    isAutoReview
      ? t(reviewMetaKey)
      : approval.escalatedFrom
        ? t('chat.workProcessEscalatedMeta')
        : t('chat.workProcessManualReviewMeta'),
    approval.status === 'rejected' ? t('chat.workProcessNotExecuted') : '',
  ].filter(Boolean);

  return {
    status: approval.status,
    verb: getToolApprovalVerb(approval, isAutoReview, t),
    message,
    metaLines,
  };
};

/**
 * A refused auto-review reads as the checks it named, or as the review failure's own sentence; the model's wording and
 * any identifiers stay in the raw receipt.
 */
const autoReviewRefusal = (approval: ConversationToolApproval, t: Translator): string => {
  if (approval.status !== 'rejected') return '';
  if (approval.failedChecks?.length)
    return t('chat.workProcessFailedChecks', {
      checks: approval.failedChecks.map((check) => t(`chat.admissionCheck.${check}`)).join(t('chat.listSeparator')),
    });
  return approval.errorCode && isErrorCode(approval.errorCode)
    ? humanizeError(new AppError(approval.errorCode), t)
    : '';
};

/** While the user decides an action the auto-review handed over, the card says what it could not establish. */
const escalationMessage = (approval: ConversationToolApproval, t: Translator): string =>
  approval.status === 'pending' && approval.escalatedFrom?.failedChecks.length
    ? t('chat.workProcessEscalatedMessage', {
        checks: approval.escalatedFrom.failedChecks
          .map((check) => t(`chat.admissionCheck.${check}`))
          .join(t('chat.listSeparator')),
      })
    : '';

const getToolApprovalVerb = (approval: ConversationToolApproval, isAutoReview: boolean, t: Translator): string => {
  const { status, reviewMethod, errorCode } = approval;
  if (status === 'cancelled')
    return t(
      errorCode === 'PERMISSION_MODE_CHANGED'
        ? 'chat.workProcessApprovalModeChanged'
        : 'chat.workProcessApprovalCancelled',
    );
  if (status === 'rejected' && errorCode) return t('chat.workProcessReviewIncomplete');
  const lane = isAutoReview ? (reviewMethod === 'rule' || reviewMethod === 'model' ? reviewMethod : 'auto') : 'manual';
  return t(APPROVAL_STATUS_VERBS[lane][status]);
};

const fallbackApprovalMessage = (status: ConversationToolApprovalStatus, t: Translator): string => {
  if (status === 'pending') return t('chat.approvalRequiredMessage');
  if (status === 'approved') return t('chat.approvalApprovedMessage');
  if (status === 'rejected') return t('chat.approvalRejectedMessage');
  return t('chat.approvalCancelledMessage');
};

const isGenericDecisionText = (value: string): boolean => /^(approved once|user denied)$/i.test(value.trim());

const isToolApprovalRejected = (approval: ConversationToolApproval | undefined): boolean =>
  approval?.status === 'rejected';

const deriveToolStatus = (call: ConversationToolCall, parsedResult: unknown): WorkProcessRowStatus => {
  if (call.status !== 'complete' && call.status !== 'error') {
    if (
      call.status === 'cancelled' ||
      (call.approval?.status === 'cancelled' && call.approval.errorCode !== 'PERMISSION_MODE_CHANGED')
    )
      return 'cancelled';
    if (call.approval?.status === 'pending') return 'running';
    if (isToolApprovalRejected(call.approval)) return 'error';
  }
  if (call.status === 'error' || call.error) return 'error';
  if (call.status !== 'complete') return call.status;
  if (resultIndicatesFailure(parsedResult)) return 'error';
  return call.status;
};

export const getToolVerb = (
  toolName: string,
  status: WorkProcessRowStatus,
  approval: ConversationToolApproval | undefined,
  t: Translator,
): string => {
  const display = getToolDisplay(toolName);
  if (approval?.status === 'pending') return getToolApprovalVerb(approval, isAutomaticToolApproval(approval), t);
  if (status === 'pending') return display.pendingVerb ? t(display.pendingVerb) : t('chat.workProcessToolPending');
  if (status === 'running') return t(display.runningVerb);
  if (status === 'skipped') return t('chat.workProcessStatusSkipped');
  if (status === 'cancelled') return t('chat.workProcessApprovalCancelled');
  return status === 'error' ? toolDisplayName(toolName, t) : t(display.completeVerb);
};

const isApprovalRequiredResult = (parsedResult: unknown): boolean => {
  const record = toRecord(parsedResult);
  return record !== null && readNestedString(record, ['error', 'details', 'code']) === 'APPROVAL_REQUIRED';
};

const resultIndicatesFailure = (parsedResult: unknown): boolean => {
  const record = toRecord(parsedResult);
  if (!record) return false;
  if (record.ok === false) return true;
  const status = String(record.status ?? readNestedValue(record, ['data', 'status']) ?? '').toLowerCase();
  return status === 'error' || status === 'failed';
};

const ARTIFACT_KINDS = ['tool-outputs', 'plans', 'investigation', 'surfaces', 'outputs'] as const;

/** A stored artifact is named by the kind of record it is; its address and hash stay in the raw receipt. */
const artifactObject = (argsPreview: string | undefined, t: Translator): string => {
  const kind = /session:\/\/([a-z-]+)\//u.exec(argsPreview ?? '')?.[1];
  const known = ARTIFACT_KINDS.find((candidate) => candidate === kind);
  return known ? t(`chat.artifactObject.${known}`) : '';
};

/** A display target is a name or a scalar argument. Containers stay with the tool diagnostics. */
const targetText = (value: unknown): string => (typeof value === 'object' ? '' : stringifyPreview(value));

function surfaceTarget(args: string | undefined, t: Translator) {
  const components = readNestedValue(toRecord(parsePreview(args)) ?? {}, ['surface', 'components']);
  const titles = Array.isArray(components) ? components.map((value) => toRecord(value)?.title) : [];
  const title = titles.find((value) => typeof value === 'string' && value.trim());
  return typeof title === 'string' ? compactText(title, 120) : components ? t('chat.workspaceChat') : '';
}

const getToolTarget = (toolName: string, argsPreview?: string): string => {
  const mcpTarget = formatMcpTarget(toolName);
  const parsed = parsePreview(argsPreview);
  const record = toRecord(parsed);
  if (!record) {
    const text = targetText(parsed);
    if (mcpTarget) return mcpTarget;
    return isJsonLike(text) || isRawPayloadPreview(text) ? '' : compactText(text, 180);
  }

  const source = targetText(record.source ?? record.from);
  const destination = targetText(record.destination ?? record.dest ?? record.to);
  if (source && destination) return compactText(`${source} -> ${destination}`, 180);
  if (mcpTarget) return mcpTarget;

  for (const key of TARGET_KEYS) {
    const text = targetText(record[key]);
    if (text) return isInternalAddress(text) ? '' : compactText(text, 180);
  }

  const fallback = Object.entries(record)
    .filter(([key]) => !RAW_PAYLOAD_TARGET_KEYS.has(key))
    .map(([, value]) => targetText(value))
    .find((text) => text.length > 0 && text.length < 160);
  return fallback ? compactText(fallback, 180) : '';
};
