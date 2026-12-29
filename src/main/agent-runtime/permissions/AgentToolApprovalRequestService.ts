import { randomUUID } from 'node:crypto';
import { AppError } from '@shared/errors/appError';
import {
  getDelegatedInteractionOwner,
  type DelegatedInteractionOwner,
} from '../interactions/DelegatedInteractionOwner';
import { buildSharedAgentEvent, type AgentEventBridgeContext } from '../AgentEventBridge';
import { auditLog, AuditWriteFailedError } from '../../runtime/AuditLog';
import { PermissionModeChangedError } from '../../runtime/RuntimePermissionStateService';
import { PermissionReviewError } from './PermissionReviewRuntime';
import type { PermissionReviewer, PermissionReviewAction, PermissionReviewVerdict } from './PermissionReviewRuntime';
import type { AdmissionRoute } from './PermissionAdmission';
import type { AgentRole } from '@shared/types/agent';
import type { ToolApprovalEscalation } from '@shared/constants/admissionChecks';
import type { AgentApprovalEventPayload, AgentEvent } from '@shared/types/agentRuntime';

export interface ToolApprovalRequestInput {
  agentId: AgentRole;
  sessionId?: string | null;
  turnId?: string;
  toolCallId: string;
  toolName: string;
  operation?: string;
  /** Fingerprint of the exact arguments under decision; recorded in the audit log, never the arguments. */
  argumentsSha256: string;
  /** The redacted arguments, shown on the approval card; never recorded in the audit log. */
  argumentsPreview?: string;
  reason: string;
  risk: 'low' | 'medium' | 'high';
  context: AgentEventBridgeContext;
  onEvent?: (event: AgentEvent) => void;
  signal?: AbortSignal;
  /** Set when an auto-review that could not decide hands this action to the user. */
  escalation?: ToolApprovalEscalation;
  /** The host an approval lets the session reach from then on; the card says so. */
  sessionHost?: string;
}

export interface ToolApprovalAnswerInput {
  sessionId?: string | null;
  turnId: string;
  approvalId: string;
  approved: boolean;
}

interface PendingToolApprovalRequest extends ToolApprovalRequestInput {
  delegatedOwner?: DelegatedInteractionOwner;
  sessionId: string | null;
  turnId: string;
  approvalId: string;
  resolve: (approved: boolean) => void;
  reject: (error: Error) => void;
  abortListener?: () => void;
}

/** What the auto-review settled: the verdict, the host-selected route, and a host-confirmed review failure if any. */
export interface AutoReviewOutcome extends PermissionReviewVerdict {
  reviewMethod: 'rule' | 'model';
  errorCode?: string;
}

const keyFor = (turnId: string, approvalId: string): string => `${turnId}::${approvalId}`;

export class AgentToolApprovalRequestService {
  private pending = new Map<string, PendingToolApprovalRequest>();

  async request(input: ToolApprovalRequestInput): Promise<boolean> {
    const turnId = input.turnId?.trim();
    if (!turnId) {
      throw new Error('Tool approval requires an active conversation turn.');
    }
    const approvalId = `tool-approval-${input.toolCallId}-${randomUUID()}`;
    const key = keyFor(turnId, approvalId);

    return new Promise<boolean>((resolve, reject) => {
      const pending: PendingToolApprovalRequest = {
        ...input,
        delegatedOwner: getDelegatedInteractionOwner(input.sessionId),
        sessionId: input.sessionId ?? null,
        turnId,
        approvalId,
        resolve,
        reject,
      };

      if (input.signal) {
        if (input.signal.aborted) {
          reject(new Error('Tool approval request was cancelled.'));
          return;
        }
        pending.abortListener = () => {
          this.cancelPending(
            key,
            input.signal?.reason instanceof PermissionModeChangedError
              ? 'PERMISSION_MODE_CHANGED'
              : 'Tool approval request was cancelled.',
          );
        };
        input.signal.addEventListener('abort', pending.abortListener, { once: true });
      }

      this.pending.set(key, pending);
      this.emit(pending, 'approval.requested', {
        approvalId,
        title: `Approve ${input.toolName}`,
        status: 'pending',
        reason: input.reason,
        kind: 'tool',
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        argumentsPreview: input.argumentsPreview,
        ...(input.sessionHost ? { sessionHost: input.sessionHost } : {}),
        question: input.reason,
        options: ['Approve once', 'Deny'],
        risk: input.risk,
        ...(input.escalation ? { escalatedFrom: input.escalation } : {}),
      });
    });
  }

  async autoReview(
    input: ToolApprovalRequestInput & {
      /** The admission decision: settled by host rule or routed to the model for a host command. */
      route: AdmissionRoute;
      action?: PermissionReviewAction;
      reviewer?: PermissionReviewer;
    },
  ): Promise<AutoReviewOutcome> {
    const reviewMethod = input.route.route;
    let errorCode: string | undefined;
    const approvalId = `auto-review-${input.toolCallId}-${randomUUID()}`;
    const synthetic: PendingToolApprovalRequest = {
      ...input,
      delegatedOwner: getDelegatedInteractionOwner(input.sessionId),
      sessionId: input.sessionId ?? null,
      turnId: input.turnId?.trim() || 'auto-review',
      approvalId,
      resolve: () => undefined,
      reject: () => undefined,
    };
    this.emit(synthetic, 'approval.requested', {
      approvalId,
      title: `Auto-review ${input.toolName}`,
      status: 'pending',
      reason: input.reason,
      kind: 'tool',
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      argumentsPreview: input.argumentsPreview,
      risk: input.risk,
      reviewer: 'auto_review',
      reviewMethod,
    });
    let verdict: PermissionReviewVerdict;
    let modeCancelled = false;
    let reviewCancelled = false;
    try {
      input.signal?.throwIfAborted();
      if (input.route.route === 'rule') {
        verdict = input.route.verdict;
      } else {
        if (!input.reviewer || !input.action)
          throw new PermissionReviewError('PERMISSION_REVIEW_UNAVAILABLE', 'no frozen reviewer is available.');
        const result = await awaitReview(input.reviewer(input.action, input.signal), input.signal);
        // Only the strict verdict crosses this boundary; route/failure metadata belongs to the host.
        verdict = { verdict: result.verdict, failedChecks: [...result.failedChecks], reason: result.reason };
      }
      // A rejection that settled before the abort stands; an approval is withdrawn by a later abort.
      if (verdict.verdict === 'allow') input.signal?.throwIfAborted();
    } catch (error) {
      modeCancelled = error instanceof PermissionModeChangedError;
      reviewCancelled = input.signal?.aborted === true && error === input.signal.reason;
      errorCode = modeCancelled
        ? 'PERMISSION_MODE_CHANGED'
        : reviewCancelled
          ? 'PERMISSION_REVIEW_CANCELLED'
          : error instanceof PermissionReviewError
            ? error.code
            : 'PERMISSION_REVIEW_FAILED';
      verdict = {
        verdict: 'deny',
        failedChecks: [],
        reason:
          error instanceof PermissionReviewError && !reviewCancelled
            ? error.message
            : `${errorCode}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    try {
      auditLog.record({
        kind: 'tool-decision',
        decidedBy: 'auto-review',
        approved: verdict.verdict === 'allow',
        verdict: verdict.verdict,
        failedChecks: verdict.failedChecks,
        reviewMethod,
        tool: input.toolName,
        ...(input.operation ? { operation: input.operation } : {}),
        toolCallId: input.toolCallId,
        argumentsSha256: input.argumentsSha256,
        risk: input.risk,
        sessionId: input.sessionId ?? null,
        turnId: input.turnId,
        ...(errorCode ? { reason: errorCode } : {}),
      });
    } catch (error) {
      if (!(error instanceof AuditWriteFailedError)) throw error;
      // An unrecorded approval is no approval; the card settles as rejected with the audit failure as its reason.
      errorCode = error.code;
      verdict = { verdict: 'deny', failedChecks: [], reason: error.message };
    }
    const approved = verdict.verdict === 'allow';
    // An undecidable review settles nothing on the card: the user approval that takes it over replaces it.
    if (verdict.verdict !== 'undecidable' || errorCode)
      this.emit(synthetic, 'approval.answered', {
        approvalId,
        title: `Auto-review ${input.toolName}`,
        status: reviewCancelled ? 'cancelled' : approved ? 'approved' : 'rejected',
        reason: verdict.reason,
        kind: 'tool',
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        answer: verdict.reason,
        risk: input.risk,
        reviewer: 'auto_review',
        reviewMethod,
        verdict: verdict.verdict,
        failedChecks: verdict.failedChecks,
        errorCode,
      });
    if (modeCancelled) throw new PermissionModeChangedError();
    return { ...verdict, reviewMethod, ...(errorCode ? { errorCode } : {}) };
  }

  isPending(sessionId: string, turnId: string, approvalId: string): boolean {
    const pending = this.pending.get(keyFor(turnId, approvalId));
    return !!pending && (pending.delegatedOwner?.ownerSessionId ?? pending.sessionId) === sessionId;
  }

  answer(input: ToolApprovalAnswerInput): void {
    const pending = this.pending.get(keyFor(input.turnId, input.approvalId));
    if (!pending) {
      throw new AppError('TOOL_APPROVAL_REQUEST_NOT_FOUND', `${input.turnId}/${input.approvalId}`);
    }
    if ((input.sessionId ?? null) !== (pending.delegatedOwner?.ownerSessionId ?? pending.sessionId)) {
      throw new AppError('SESSION_OWNER_DENIED', 'pending approval request belongs to a different session.');
    }

    // Recorded before the request settles: if the record cannot be written the request stays pending and the answer fails.
    auditLog.record({
      kind: 'tool-decision',
      decidedBy: 'user',
      approved: input.approved,
      tool: pending.toolName,
      ...(pending.operation ? { operation: pending.operation } : {}),
      toolCallId: pending.toolCallId,
      argumentsSha256: pending.argumentsSha256,
      risk: pending.risk,
      sessionId: pending.sessionId,
      turnId: pending.turnId,
      ...(pending.escalation ? { escalatedFrom: 'auto-review' as const } : {}),
    });
    this.deletePending(pending);
    this.emit(pending, 'approval.answered', {
      approvalId: pending.approvalId,
      title: `Approve ${pending.toolName}`,
      status: input.approved ? 'approved' : 'rejected',
      reason: pending.reason,
      kind: 'tool',
      toolCallId: pending.toolCallId,
      toolName: pending.toolName,
      answer: input.approved ? '已批准一次' : '用户已拒绝',
      risk: pending.risk,
      ...(pending.escalation ? { escalatedFrom: pending.escalation } : {}),
    });
    pending.resolve(input.approved);
  }

  cancelTurn(turnId?: string): void {
    if (!turnId) return;
    for (const [key, pending] of Array.from(this.pending.entries())) {
      if (pending.turnId === turnId) {
        this.cancelPending(key, 'Tool approval request was cancelled.');
      }
    }
  }

  private cancelPending(key: string, reason: string): void {
    const pending = this.pending.get(key);
    if (!pending) return;
    this.deletePending(pending);
    this.emit(pending, 'approval.answered', {
      approvalId: pending.approvalId,
      title: `Approve ${pending.toolName}`,
      status: 'cancelled',
      reason: pending.reason,
      kind: 'tool',
      toolCallId: pending.toolCallId,
      toolName: pending.toolName,
      answer: reason,
      errorCode: reason === 'PERMISSION_MODE_CHANGED' ? reason : undefined,
      risk: pending.risk,
    });
    pending.reject(
      pending.signal?.reason instanceof PermissionModeChangedError ? pending.signal.reason : new Error(reason),
    );
  }

  private deletePending(pending: PendingToolApprovalRequest): void {
    this.pending.delete(keyFor(pending.turnId, pending.approvalId));
    if (pending.abortListener && pending.signal) {
      pending.signal.removeEventListener('abort', pending.abortListener);
    }
  }

  private emit(
    pending: PendingToolApprovalRequest,
    type: 'approval.requested' | 'approval.answered',
    payload: AgentApprovalEventPayload,
  ): void {
    const owner = pending.delegatedOwner;
    pending.onEvent?.(
      buildSharedAgentEvent(
        type,
        owner
          ? {
              ...payload,
              delegatedRequest: {
                executionId: owner.executionId,
                childSessionId: owner.childSessionId,
                turnId: pending.turnId,
              },
            }
          : payload,
        owner ? { ...pending.context, sessionId: owner.ownerSessionId } : pending.context,
      ),
    );
  }
}

export const agentToolApprovalRequestService = new AgentToolApprovalRequestService();

async function awaitReview<T>(review: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return review;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = () => {
      settled = true;
      signal.removeEventListener('abort', abort);
    };
    const abort = () => {
      finish();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    review.then(
      (value) => {
        if (settled) return;
        finish();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        finish();
        reject(error);
      },
    );
  });
}
