/**
 * Composition root of the agent runtime. It constructs every collaborator of the AgentOrchestrator façade once and
 * hands each the narrow interfaces it declares. The one late binding is the subagent runner's profile turns: a child
 * turn runs through the same profile-turn runner whose tools include the subagent runner's.
 */

import {
  enforceMissionTurnCompletion,
  enforceMissionTurnReadiness,
} from '../../investigation/missionCompletionContract';
import { investigationArtifactService } from '../../investigation/InvestigationArtifactService';
import { describeOpenInvestigationWork } from '../../investigation/openInvestigationWork';
import { TokenizerService } from '../core/TokenizerService';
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

async function withCurrentReviews<T extends Omit<TurnCompletionInput, 'finalAnswerText'>>(input: T) {
  if (!input.sessionId || input.disposition !== 'completed' || !input.investigationMission) return input;
  const registry = new TaskRegistry(createSessionTaskStore(input.sessionId));
  return { ...input, independentReviews: await registry.currentIndependentReads('verifier') };
}

export function createAgentOrchestrator(): AgentOrchestrator {
  const slots = new AgentSlotRegistry();
  const mcp = new McpConnectionCoordinator();
  const deferredActivation = new DeferredToolActivationTracker();
  const tokenizerService = new TokenizerService();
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
    continuationHooks: {
      describeOpenWork: (sessionId) => describeOpenInvestigationWork(investigationArtifactService, sessionId),
    },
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
