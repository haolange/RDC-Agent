import { AppError } from '@shared/errors/appError';
import { ADMISSION_CHECK_REMEDY, type AdmissionCheck, type AdmissionRemedy } from '@shared/constants/admissionChecks';
import { auditArgumentsHash, auditLog } from '../../runtime/AuditLog';
import { redactedArgumentsPreview } from '../../runtime/secretRedaction';
import {
  agentPermissionPolicyService,
  type AgentPermissionDecision,
  type AgentPermissionDecisionInput,
} from './AgentPermissionPolicy';
import {
  agentToolApprovalRequestService,
  type AutoReviewOutcome,
  type ToolApprovalRequestInput,
} from './AgentToolApprovalRequestService';
import { routeAdmissionRequest, type TurnAdmission } from './PermissionAdmission';
import { grantNetworkHost, grantedNetworkHosts } from './NetworkHostGrants';
import { isToolDeniedByPolicy } from './PolicyCompiler';
import type { RuntimePermissionState } from '@shared/types/runtimePermission';
import type { PermissionReviewer } from './PermissionReviewRuntime';

/** The refusal names its source, the failed checks and the available remedies. */
interface AdmissionDenial {
  code: 'TOOL_PERMISSION_DENIED' | 'AUTO_REVIEW_DENIED';
  risk: AgentPermissionDecision['risk'];
  failedChecks: { check: AdmissionCheck; remedy: AdmissionRemedy }[];
  exits: ('human-approval' | 'permission-mode' | 'satisfy-host-checks')[];
  reason: string;
  errorCode?: string;
}

export class ToolPermissionDenied extends AppError {
  constructor(
    message: string,
    readonly requiresApproval = false,
    readonly details?: AdmissionDenial,
  ) {
    super('TOOL_PERMISSION_DENIED', message);
    this.name = 'ToolPermissionDenied';
  }
}

function admissionDenial(
  code: AdmissionDenial['code'],
  risk: AgentPermissionDecision['risk'],
  outcome: AutoReviewOutcome,
): ToolPermissionDenied {
  const details: AdmissionDenial = {
    code,
    risk,
    failedChecks: outcome.failedChecks.map((check) => ({ check, remedy: ADMISSION_CHECK_REMEDY[check] })),
    exits:
      outcome.reviewMethod === 'rule' && outcome.failedChecks.length
        ? ['satisfy-host-checks']
        : ['human-approval', 'permission-mode'],
    reason: outcome.reason,
    ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
  };
  return new ToolPermissionDenied(`The action was not executed.\n${JSON.stringify(details)}`, false, details);
}

export interface ToolPermissionAuthorizationInput {
  decision: Omit<AgentPermissionDecisionInput, 'permissionState'>;
  approval?: Omit<ToolApprovalRequestInput, 'reason' | 'risk' | 'signal' | 'argumentsSha256' | 'argumentsPreview'>;
  /** This turn's admission (host facts first) and the review model for what they leave open. */
  review?: { admission?: TurnAdmission; reviewPermission?: PermissionReviewer };
  assertLive: () => void;
}

/** Every authorization attempt belongs to exactly one main-owned revision. */
export async function authorizeToolPermission(
  input: ToolPermissionAuthorizationInput,
  permissionState: RuntimePermissionState,
  signal: AbortSignal,
) {
  const decision = agentPermissionPolicyService.evaluate({
    ...input.decision,
    permissionState,
    grantedNetworkHosts: grantedNetworkHosts(input.approval?.sessionId),
  });
  const toolCall = input.decision.toolCall;
  const argumentsSha256 = auditArgumentsHash(toolCall.arguments);
  const operation = decision.operation ?? toolCall.name;
  const approval = input.approval
    ? { ...input.approval, toolName: operation, argumentsPreview: redactedArgumentsPreview(toolCall.arguments) }
    : undefined;
  const policy = input.decision.compiledPolicy;
  const request = {
    decision,
    toolCall,
    tool: input.decision.tool,
    executionContext: input.decision.executionContext,
    isToolDenied: policy && ((name: string) => isToolDeniedByPolicy(policy, name)),
  };
  const assess = () =>
    input.review?.admission?.assess(request, argumentsSha256) ?? {
      route: routeAdmissionRequest(request),
      settle: undefined,
    };
  const recordPolicyDecision = (approved: boolean, reason = decision.reason) =>
    auditLog.record({
      kind: 'tool-decision',
      decidedBy: 'policy',
      approved,
      tool: operation,
      toolCallId: toolCall.id,
      argumentsSha256,
      risk: decision.risk,
      sessionId: approval?.sessionId ?? null,
      turnId: approval?.turnId,
      ...(reason ? { reason: reason.slice(0, 200) } : {}),
    });
  if (decision.action === 'deny') {
    if (decision.argumentError) throw decision.argumentError;
    recordPolicyDecision(false);
    throw new ToolPermissionDenied(decision.reason ?? 'Policy denied this tool call.');
  }
  if (decision.requiresHostChecks) {
    const check = () => {
      const { route } = assess();
      if (route.route !== 'rule') throw new ToolPermissionDenied('Required host checks did not decide the operation.');
      if (route.verdict.verdict === 'deny') {
        recordPolicyDecision(false, route.verdict.reason);
        throw admissionDenial('TOOL_PERMISSION_DENIED', decision.risk, { ...route.verdict, reviewMethod: 'rule' });
      }
      return route.verdict;
    };
    // An explicit user floor and protected paths still require their own authorization after all host guards hold.
    if (decision.action !== 'auto_review') check();
    decision.recheckHostFacts = () => {
      check();
    };
  }
  if (decision.action === 'allow') recordPolicyDecision(true);
  if (decision.action === 'ask_user') {
    if (!approval)
      throw new ToolPermissionDenied(decision.reason ?? 'Tool approval requires an active conversation turn.', true);
    const reason = decision.reason ?? 'Tool requires approval.';
    const approved = await agentToolApprovalRequestService.request({
      ...approval,
      argumentsSha256,
      reason,
      risk: decision.risk,
      signal,
      ...(decision.sessionHost ? { sessionHost: decision.sessionHost } : {}),
    });
    if (!approved) throw new ToolPermissionDenied(`User denied this tool call. ${reason}`);
    if (decision.sessionHost && approval.sessionId) grantNetworkHost(approval.sessionId, decision.sessionHost);
  }
  if (decision.action === 'auto_review') {
    if (!approval) throw new ToolPermissionDenied('Auto-review requires an active conversation turn.');
    const { route, settle } = assess();
    const verdict = await agentToolApprovalRequestService.autoReview({
      ...approval,
      argumentsSha256,
      route,
      action:
        route.route === 'model'
          ? {
              tool: toolCall.name,
              arguments: structuredClone(toolCall.arguments),
              outbound: !!input.decision.tool.effects?.network?.url,
              facts: {
                workspaceRoot: input.decision.executionContext?.workspaceRoot ?? input.decision.projectRootPath ?? null,
              },
            }
          : undefined,
      reviewer: input.review?.reviewPermission,
      reason: decision.reason ?? 'Tool requires review.',
      risk: decision.risk,
      signal,
    });
    if (verdict.verdict === 'undecidable' && !verdict.errorCode) {
      // The one way out of an undecidable review: the user decides this exact call once. Never a mode change.
      const approved = await agentToolApprovalRequestService.request({
        ...approval,
        argumentsSha256,
        reason: verdict.reason,
        risk: decision.risk,
        signal,
        escalation: { reviewer: 'auto_review', reviewMethod: verdict.reviewMethod, failedChecks: verdict.failedChecks },
      });
      if (!approved) {
        settle?.(
          { verdict: 'deny', failedChecks: verdict.failedChecks, reason: 'The user denied this action.' },
          { byUser: true },
        );
        throw new ToolPermissionDenied(`User denied this tool call. ${verdict.reason}`);
      }
      settle?.({ verdict: 'allow', failedChecks: [], reason: 'The user approved this action once.' });
    } else {
      if (!verdict.errorCode) settle?.(verdict);
      if (verdict.verdict !== 'allow') throw admissionDenial('AUTO_REVIEW_DENIED', decision.risk, verdict);
    }
  }
  input.assertLive();
  return decision;
}
