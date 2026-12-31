import { ownsReplayLifecycle } from '@shared/types/agentManifest';
import { GpuOperationInputSchema } from './GpuToolInput';
import { revertsIntervention } from './GpuOperationPolicy';
import { readReplayIsolation } from './GpuHostControls';
import {
  outstandingInterventions,
  gpuExecutionReceipts,
  receiptsForReplay,
  type GpuExecutionReceipts,
} from './GpuExecutionReceipts';
import type { GpuOperationDefinition } from './GpuOperationCatalog';
import type {
  AdmissionAdapter,
  AdmissionAssessment,
  AdmissionFact,
  AdmissionRequest,
  AdmissionTurn,
} from '../agent-runtime/permissions/PermissionAdmission';

const SHA256 = /^[a-f0-9]{64}$/i;

const fact = (check: AdmissionFact['check'], holds: boolean, basis: string): AdmissionFact => ({
  check,
  state: holds ? 'holds' : 'fails',
  basis,
});

function sourceBinding(definition: GpuOperationDefinition, args: Record<string, unknown>): AdmissionFact | null {
  const properties = definition.input_schema.properties as Record<string, unknown>;
  if (!definition.effects.includes('shader_replacement') && !Object.hasOwn(properties, 'expected_source_hash'))
    return null;
  const hash = args.expected_source_hash;
  const bound = Object.hasOwn(properties, 'expected_source_hash') && typeof hash === 'string' && SHA256.test(hash);
  return fact(
    'source-bound',
    bound,
    bound
      ? 'The native operation checks the expected hash of the source it replaces.'
      : 'The intervention must bind the source it changes through the catalog’s expected_source_hash argument.',
  );
}

/** Replay interventions are admitted from the live binding and signed evidence. The agent chooses the target. */
function assessIntervention(
  request: AdmissionRequest,
  turn: AdmissionTurn,
  host: GpuAdmissionHost,
): AdmissionAssessment | null {
  if (
    !request.tool.spec.capture ||
    request.tool.spec.access !== 'execute' ||
    !('operation' in request.toolCall.arguments)
  )
    return null;
  const context = request.executionContext;
  const binding = context?.gpuBinding;
  const identity = binding?.identity;
  const input = GpuOperationInputSchema.parse(request.toolCall.arguments);
  if (!context?.sessionId || !context.projectId || !binding || !identity || 'discovery' in input) return null;
  const definitions = binding.definitions as readonly GpuOperationDefinition[];
  const definition = definitions.find((item) => item.name === input.operation);
  if (!definition || definition.evidence_kind !== 'intervention') return null;
  const receipts = receiptsForReplay(host.receipts, identity);
  const isolation = host.replayIsolation(
    {
      sessionId: context.sessionId,
      projectId: context.projectId,
      contextId: identity.contextId,
      leaseVersion: identity.version,
    },
    context,
  );
  const experimentId = input.experimentId;
  const baseline = receipts.some(
    (receipt) =>
      receipt.evidence.kind === 'measurement' &&
      receipt.experimentId === experimentId &&
      outstandingInterventions(receipts.filter((prior) => prior.completedAt <= receipt.startedAt)).length === 0,
  );
  const rollback = definitions.some((item) => revertsIntervention(item, definition));
  const owner =
    isolation.available &&
    context.sessionId === turn.sessionId &&
    context.projectId === turn.projectId &&
    context.turnId === turn.turnId &&
    context.agentId === turn.agentId &&
    turn.accessCeiling === 'full' &&
    (!turn.captureScope || context.captureControl?.coversBoundReplay(identity) === true);
  const restored = outstandingInterventions(receipts).length === 0;
  const facts: AdmissionFact[] = [
    fact(
      'identity-current',
      owner,
      owner
        ? 'This turn holds the owning replay exclusively.'
        : 'This turn does not hold the owning replay exclusively.',
    ),
    fact(
      'baseline-recorded',
      baseline,
      baseline
        ? 'A signed baseline measurement of this experiment exists on the current replay.'
        : experimentId === undefined
          ? 'The intervention names no experiment; record its baseline under an experiment first.'
          : 'No signed baseline measurement of this experiment exists on the current replay.',
    ),
    fact(
      'rollback-available',
      rollback,
      rollback
        ? 'An available tool can revert this change.'
        : 'No permitted tool in the frozen catalog can revert this change.',
    ),
  ];
  const source = sourceBinding(definition, input.args);
  if (source) facts.push(source);
  facts.push(
    fact(
      'prior-reverted',
      restored,
      restored
        ? 'No earlier change is still applied on this replay.'
        : 'Revert the outstanding change on this replay before applying another.',
    ),
  );
  return { coverage: 'covered', facts };
}

/**
 * Selection needs a named input in a frozen scope. Returning to the signed entry and recovering the same
 * replay use the owning controller's identity and readiness.
 */
function assessReplayLifecycle(request: AdmissionRequest, turn: AdmissionTurn): AdmissionAssessment | null {
  if (!request.tool.spec.capture) return null;
  const step = request.toolCall.arguments.action;
  if (step !== 'capture_select' && step !== 'capture_restore' && step !== 'capture_recover') return null;
  const scope = turn.captureScope?.inputs;
  const owner = ownsReplayLifecycle(turn);
  const readiness = turn.captureReadiness();
  // A quarantine blocks every change but the recovery that acts on it.
  const usable =
    readiness !== null &&
    (readiness.state === 'ready' || (readiness.exit === 'agent-recover' && step === 'capture_recover'));
  const facts: AdmissionFact[] = [
    fact(
      'authorized',
      step === 'capture_select' ? scope !== undefined : readiness !== null,
      step === 'capture_select'
        ? scope
          ? 'The approved plan lists selectable capture inputs.'
          : 'Selecting another input requires a frozen capture scope.'
        : readiness
          ? 'The owning turn has a signed capture entry.'
          : 'This turn has no signed capture entry.',
    ),
    fact(
      'identity-current',
      owner && usable,
      !owner
        ? 'Only the owning execution turn with a full access ceiling changes the replay.'
        : usable
          ? 'This is the owning execution turn and its replay can change now.'
          : readiness === null
            ? 'This turn owns no managed replay.'
            : `The replay cannot change now (${readiness.state === 'blocked' ? readiness.code : 'ready'}).`,
    ),
  ];
  if (step === 'capture_select' && scope) {
    const inputId = request.toolCall.arguments.inputId;
    const inScope = typeof inputId === 'string' && scope.some((entry) => entry.inputId === inputId);
    facts.push(
      fact(
        'target-matches',
        inScope,
        inScope
          ? 'The selected input is in the approved capture scope.'
          : 'The selected input is outside the approved capture scope.',
      ),
    );
  }
  return { coverage: 'covered', facts };
}

/** What the adapter reads from the host: the session's signed receipts and the turn's hold on the owning replay. */
export interface GpuAdmissionHost {
  receipts: Pick<GpuExecutionReceipts, 'list'>;
  replayIsolation: typeof readReplayIsolation;
}

export function createGpuAdmissionAdapter(
  host: GpuAdmissionHost = { receipts: gpuExecutionReceipts, replayIsolation: readReplayIsolation },
): AdmissionAdapter {
  return (request, turn) => assessReplayLifecycle(request, turn) ?? assessIntervention(request, turn, host);
}
