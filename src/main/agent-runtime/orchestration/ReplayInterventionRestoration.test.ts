/** A replay change left applied: what the host asks of the turn, whether the rollback was called directly or not. */

import { describe, expect, it, vi } from 'vitest';
import { asScriptCalls } from '../../testing/asScriptCalls';
import { replayInterventionRestorationFeedback } from './ReplayInterventionRestoration';
import type { AgentMessage } from '../core/types';
import type { TurnCompletionDeclaration } from './TurnCoordinator';
import type { AgentTurnRun } from './AgentTurnRunner';

vi.mock('../../gpu-tool/GpuTurnBindings', () => ({
  getGpuTurnBinding: () => ({
    identity: { ownerSessionId: 'session' },
    definitions: [{ name: 'shader.replace' }, { name: 'shader.revert', input_schema: { type: 'object' } }],
  }),
}));
vi.mock('../../gpu-tool/GpuExecutionReceipts', () => ({
  gpuExecutionReceipts: {},
  receiptsForReplay: () => [],
  outstandingInterventions: () => [
    {
      operation: 'shader.replace',
      experimentId: 'experiment',
      replaySessionId: 'replay',
      completedAt: 10,
      evidence: { replacementId: 'replacement' },
    },
  ],
}));
vi.mock('../../gpu-tool/GpuOperationPolicy', () => ({
  assertGpuBindingOwnership: () => {},
  revertsIntervention: (tool: { name: string }) => tool.name === 'shader.revert',
  validateGpuArguments: () => {},
}));
vi.mock('../permissions/PolicyCompiler', () => ({ isToolDeniedByPolicy: () => false }));

const failedRevert: AgentMessage[] = [
  {
    role: 'assistant',
    content: [
      {
        type: 'toolCall',
        id: 'revert-call',
        name: 'gpu',
        arguments: {
          operation: 'shader.revert',
          experimentId: 'experiment',
          args: { replacement_id: 'replacement' },
        },
      },
    ],
    model: 'test',
    provider: 'test',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    stopReason: 'toolUse',
    timestamp: 11,
  },
  {
    role: 'toolResult',
    toolCallId: 'revert-call',
    toolName: 'gpu',
    content: [{ type: 'text', text: 'replay not restored' }],
    isError: true,
    details: { code: 'GPU_NATIVE_FAILURE' },
    timestamp: 12,
  },
];

const feedback = (messages: AgentMessage[], recoveryState: string[]) =>
  replayInterventionRestorationFeedback(
    {
      executionScopeId: 'session',
      input: { projectId: 'project' },
      turnHandle: { turnId: 'turn', runtimePlan: { accessCeiling: 'full' } },
      preparedRuntime: {},
      slot: { agent: { messages } },
    } as unknown as AgentTurnRun,
    {
      disposition: 'partial',
      result: { unresolved: [{}], recoveryState },
    } as unknown as TurnCompletionDeclaration,
  );

describe.each([
  ['a direct call', failedRevert],
  ['a call a script made', asScriptCalls(failedRevert)],
])('a failed rollback by %s', (_how, messages) => {
  it('is named as the attempt and accepted once the declaration records it', () => {
    expect(feedback(messages, [])?.next).toContain('tool call revert-call still prevents recovery');
    expect(feedback(messages, ['revert-call failed'])).toBeUndefined();
  });
});
