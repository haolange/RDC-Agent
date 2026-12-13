import { createHash } from 'node:crypto';
import { AppError } from '@shared/errors/appError';
import type { AdmissionCheck } from '@shared/constants/admissionChecks';
import type { AgentAccessCeiling } from '@shared/types/agentManifest';
import type { CaptureReadiness } from '@shared/types/captureReplay';
import type { ToolCall } from '@shared/types/tool';
import type { AgentTool, ToolExecutionContext } from '../agent/AgentTool';
import type { AgentPermissionDecision } from './AgentPermissionPolicy';
import type { PermissionReviewVerdict } from './PermissionReviewRuntime';
import type { InvestigationPlanContract } from '../../sessions/run/investigationPlanContract';

/** A fact the host cannot verify fails: a text model cannot verify host state either. */
export type AdmissionFactState = 'holds' | 'fails';

export interface AdmissionFact {
  check: AdmissionCheck;
  state: AdmissionFactState;
  /** One plain sentence on what the host verified, for the permission decision. */
  basis: string;
}

/** A covered operation is fully decided by the host's facts about its tool and execution context. */
export interface AdmissionAssessment {
  coverage: 'covered' | 'uncovered';
  facts: AdmissionFact[];
}

export interface AdmissionTurn {
  sessionId: string;
  projectId: string | null;
  turnId: string;
  agentId: string;
  accessCeiling: AgentAccessCeiling;
  captureScope: NonNullable<InvestigationPlanContract['captureScope']> | null;
  /** Whether the turn's approved capture can change now, or null when the turn owns no approved capture. */
  captureReadiness: () => CaptureReadiness | null;
}

export interface AdmissionRequest {
  decision: AgentPermissionDecision;
  /** Checks another tool needed to complete the operation, such as its catalog rollback. */
  isToolDenied?: (name: string) => boolean;
  toolCall: ToolCall;
  tool: AgentTool;
  executionContext?: ToolExecutionContext;
}

/** A domain adapter answers for the operations it recognises and returns null for everything else. */
export type AdmissionAdapter = (request: AdmissionRequest, turn: AdmissionTurn) => AdmissionAssessment | null;

const adapters: AdmissionAdapter[] = [];

/** Domain modules register their adapters at startup, as the RDC module registers its shell baseline. */
export function registerAdmissionAdapter(adapter: AdmissionAdapter): void {
  if (!adapters.includes(adapter)) adapters.push(adapter);
}

export type AdmissionRoute = { route: 'rule'; verdict: PermissionReviewVerdict } | { route: 'model' };

const ruleVerdict = (verdict: PermissionReviewVerdict): AdmissionRoute => ({ route: 'rule', verdict });

export function decideAdmission(
  assessment: AdmissionAssessment | null,
  risk: AgentPermissionDecision['risk'],
  reason: string,
  modelReviewable = false,
  requiresHostChecks = false,
): AdmissionRoute {
  const failing = assessment?.facts.filter((fact) => fact.state === 'fails') ?? [];
  if (failing.length)
    return ruleVerdict({
      verdict: 'deny',
      failedChecks: [...new Set(failing.map((fact) => fact.check))],
      reason: failing.map((fact) => fact.basis).join(' '),
    });
  if (requiresHostChecks && (assessment?.coverage !== 'covered' || !assessment.facts.length))
    return ruleVerdict({
      verdict: 'deny',
      failedChecks: ['identity-current'],
      reason: 'Required host checks are unavailable.',
    });
  if (assessment?.coverage === 'covered')
    return ruleVerdict({
      verdict: 'allow',
      failedChecks: [],
      reason: 'The tool is allowed and every host check holds.',
    });
  if (modelReviewable) return { route: 'model' };
  if (!assessment && risk === 'low')
    return ruleVerdict({ verdict: 'allow', failedChecks: [], reason: `RULE_APPROVED: ${reason}` });
  return ruleVerdict({
    verdict: 'undecidable',
    failedChecks: ['authorized'],
    reason: `Specific user authorization required. ${reason}`,
  });
}

/**
 * The review model sees an action whole only when it is a host command, actual interpreter source, or an outbound
 * request whose query or URL is its entire effect; anything else is decided by host rules or the user.
 */
export function routeAdmissionRequest(
  request: AdmissionRequest,
  assessment: AdmissionAssessment | null = null,
): AdmissionRoute {
  const spec = request.tool.spec;
  const arg = spec.shellCommand ?? spec.hostCode;
  const hostProgram =
    !!arg &&
    typeof request.toolCall.arguments[arg] === 'string' &&
    !spec.capture?.nativeOperation?.(request.toolCall.arguments);
  return decideAdmission(
    assessment,
    request.decision.risk,
    request.decision.reason ?? 'Review required',
    hostProgram || !!request.tool.effects?.network?.url,
    request.decision.requiresHostChecks,
  );
}

interface SettledRefusal {
  factsFingerprint: string;
  verdict: PermissionReviewVerdict;
  terminal: boolean;
}

/**
 * One turn's admission. It remembers each refused action so that the same action with unchanged facts is refused
 * again without sampling the model; a refusal by the user is final for the turn. Memory only, never persisted.
 */
export class TurnAdmission {
  private readonly refusals = new Map<string, SettledRefusal>();

  constructor(private readonly turn: AdmissionTurn) {}

  assess(request: AdmissionRequest, argumentsSha256: string): { route: AdmissionRoute; settle: AdmissionSettle } {
    const key = `${request.toolCall.name}:${argumentsSha256}`;
    let assessment: AdmissionAssessment | null = null;
    try {
      for (const adapter of adapters) {
        assessment = adapter(request, this.turn);
        if (assessment) break;
      }
    } catch (error) {
      // A fact the host cannot verify for an action it recognises refuses the action; it is never guessed.
      if (!(error instanceof AppError)) throw error;
      assessment = {
        coverage: 'uncovered',
        facts: [{ check: 'identity-current', state: 'fails', basis: error.message }],
      };
    }
    const factsFingerprint = fingerprint(assessment);
    const previous = this.refusals.get(key);
    const route =
      previous && (previous.terminal || previous.factsFingerprint === factsFingerprint)
        ? ruleVerdict({
            ...previous.verdict,
            reason: `Refused earlier in this turn with the same facts. ${previous.verdict.reason}`,
          })
        : routeAdmissionRequest(request, assessment);
    return {
      route,
      settle: (verdict, options) => {
        if (verdict.verdict === 'allow') this.refusals.delete(key);
        else this.refusals.set(key, { factsFingerprint, verdict, terminal: options?.byUser === true });
      },
    };
  }
}

/** Records how the action settled; errors are not verdicts and are not remembered. */
export type AdmissionSettle = (verdict: PermissionReviewVerdict, options?: { byUser?: boolean }) => void;

function fingerprint(assessment: AdmissionAssessment | null): string {
  const states = assessment ? assessment.facts.map((fact) => [fact.check, fact.state]) : [];
  return createHash('sha256')
    .update(JSON.stringify([assessment?.coverage ?? null, states]))
    .digest('hex');
}
