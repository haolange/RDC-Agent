/**
 * Composition root of the agent runtime. It constructs every collaborator of the AgentOrchestrator façade once and
 * hands each the narrow interfaces it declares. The one late binding is the subagent runner's profile turns: a child
 * turn runs through the same profile-turn runner whose tools include the subagent runner's.
 */

import {
  enforceMissionTurnCompletion,
  enforceMissionTurnReadiness,
} from '../../investigation/missionCompletionContract';
import { INDEPENDENT_REVIEW_PROFILE_ID } from '../../sessions/run/investigationPlanContract';
import { tokenizerService } from '../core/TokenizerService';
import { scopedMemoryStores } from '../memory/MemoryStore';
import { TaskRegistry, createSessionTaskStore } from '../tasks';
import { AgentOrchestrator } from './AgentOrchestrator';
import { AgentSlotRegistry } from './AgentSlotRegistry';
import { AgentTurnRunner } from './AgentTurnRunner';
import { createBackgroundSubagentService } from './BackgroundSubagentService';
import { DeferredToolActivationTracker } from './DeferredToolActivationTracker';
import { McpConnectionCoordinator } from './McpConnectionCoordinator';
import { ProfileTurnRunner } from './ProfileTurnRunner';
import { ProviderRouteCredentials } from './ProviderRouteCredentials';
import { PromptPlanForTurn } from './PromptPlanForTurn';
import { RuntimeToolAssembly } from './RuntimeToolAssembly';
import { SubagentRunner } from './SubagentRunner';
import { routeTaskChanges } from './TaskChangeRouting';
import { ToolExecutorFactory } from './ToolExecutorFactory';
import { TurnPreparationService } from './TurnPreparationService';
import { turnCoordinator } from './TurnCoordinator';
import { resolveExecutionScopeId } from './executionScope';
import type { TurnCompletionInput } from '../agent/TurnCompletionValidator';
import type { ActiveTurnLookup } from './orchestratorTypes';

/** The live turn of a session or scope, as the turn coordinator owns it. */
const activeTurns: ActiveTurnLookup = {
  getActiveTurn: (sessionId) => turnCoordinator.getActive(resolveExecutionScopeId(sessionId)),
};

/**
 * The independent reviews a completed investigation counts: those of the profile its approved contract froze. A
 * Mission turn without an approved plan is held to the same reviewer the host writes into every contract.
 */
async function withCurrentReviews<T extends Omit<TurnCompletionInput, 'finalAnswerText'>>(input: T) {
  if (!input.sessionId || input.disposition !== 'completed' || !input.investigationMission) return input;
  const registry = new TaskRegistry(createSessionTaskStore(input.sessionId));
  const profileId = input.independentReviewProfileId ?? INDEPENDENT_REVIEW_PROFILE_ID;
  return { ...input, independentReviews: await registry.currentIndependentReads(profileId) };
}

export function createAgentOrchestrator(): AgentOrchestrator {
  const slots = new AgentSlotRegistry();
  const mcp = new McpConnectionCoordinator();
  const deferredActivation = new DeferredToolActivationTracker();
  const promptPlan = new PromptPlanForTurn();
  slots.initializeDefaults();

  const subagents = new SubagentRunner({ prompts: promptPlan, activeTurns });
  const backgroundSubagents = createBackgroundSubagentService(subagents);
  subagents.setBackgroundStarter((input) => backgroundSubagents.start(input));

  const tools = new RuntimeToolAssembly({
    mcp,
    activeTurns,
    memory: scopedMemoryStores,
    subagentTools: subagents,
    backgroundTools: backgroundSubagents,
  });
  const toolExecutors = new ToolExecutorFactory({ slots, deferredActivation, activeTurns, tools, toolPolicy: tools });
  const turnPrep = new TurnPreparationService({ mcp, deferredActivation, tools });
  const turnRunner = new AgentTurnRunner({
    validateCompletion: async (input) => enforceMissionTurnCompletion(await withCurrentReviews(input)),
    validateCompletionReadiness: async (input) => enforceMissionTurnReadiness(await withCurrentReviews(input)),
    slots,
    deferredActivation,
    tokenizerService,
    tools,
    toolExecutors,
  });

  const credentials = new ProviderRouteCredentials(slots);
  const profileTurns = new ProfileTurnRunner({ slots, credentials, promptPlan, turnPrep, turnRunner, toolExecutors });
  subagents.bindProfileTurns(profileTurns);

  return new AgentOrchestrator({
    slots,
    mcp,
    deferredActivation,
    credentials,
    toolExecutors,
    turnPrep,
    profileTurns,
    backgroundSubagents,
  });
}

export const agentOrchestrator = createAgentOrchestrator();
// Once per process, beside the one orchestrator: every Task write reaches the live turn and the right rail.
routeTaskChanges(activeTurns);
