import {
  INVESTIGATION_DELIVERABLES,
  type DeliverablePolicy,
  type InvestigationDeliverable,
} from '../types/renderdocInvestigation';
import type { AgentRuntimeSettings } from '../types/settings';

/** The user's standing choice for one deliverable; one they never set is `auto`. */
export function deliverablePolicy(
  runtime: Pick<AgentRuntimeSettings, 'deliverables'>,
  deliverable: InvestigationDeliverable,
): DeliverablePolicy {
  return runtime.deliverables?.[deliverable] ?? 'auto';
}

/** The deliverables every investigation plan lists under the user's standing choices. */
export function requiredDeliverables(runtime: Pick<AgentRuntimeSettings, 'deliverables'>): InvestigationDeliverable[] {
  return INVESTIGATION_DELIVERABLES.filter((deliverable) => deliverablePolicy(runtime, deliverable) === 'required');
}
