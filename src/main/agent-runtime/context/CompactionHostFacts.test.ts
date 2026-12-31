import { describe, expect, it } from 'vitest';
import { ERROR_CODES, type ErrorCode } from '@shared/errors/errorCodes';
import { asScriptCalls } from '../../testing/asScriptCalls';
import { toolFailure, toolResultMessage } from '../../runtime/toolFailure';
import { buildCompactionHostFacts, HOST_FACTS_MAX_TOKENS } from './CompactionHostFacts';
import type { AgentMessage, ToolResultMessage } from '../core/types';
import type { TaskRecord } from '../tasks/TaskContracts';

const makeTask = (overrides: Partial<TaskRecord> & { id: string }): TaskRecord => ({
  number: 1,
  subject: `Task ${overrides.id}`,
  description: 'desc',
  status: 'in_progress',
  blockedBy: [],
  blocks: [],
  completionRequirements: [],
  executionRequired: true,
  executionIds: [],
  revision: 1,
  createdAt: 1,
  updatedAt: 10,
  ...overrides,
});

const toolError = (
  toolName: string,
  code: ErrorCode,
  text: string,
  timestamp: number,
  details?: Record<string, unknown>,
): ToolResultMessage => ({
  ...toolResultMessage({ id: `call-${timestamp}`, name: toolName }, toolFailure(code, text, details)),
  timestamp,
});

/** A failure recorded before results carried a code. */
const uncodedToolError = (toolName: string, text: string, timestamp: number): ToolResultMessage =>
  ({ ...toolError(toolName, 'TOOL_EXECUTION_FAILED', text, timestamp), details: undefined }) as never;

describe('CompactionHostFacts', () => {
  it('renders authoritative task status, capture identity, and deduped failure counts from full journal prefix', () => {
    const journal: AgentMessage[] = [
      { role: 'user', content: 'diagnose', timestamp: 1 },
      toolError('gpu', 'GPU_NATIVE_FAILURE', 'Switch blocked on device', 2, {
        runtimeRecovery: { status: 'blocked', code: 'GPU_CAPTURE_OPEN_FAILED', exit: 'ask-user' },
      }),
      toolError('shell', 'GPU_NATIVE_FAILURE', 'stdout named GPU_SHADER_TIMEOUT during trace', 3),
      toolError('shell', 'GPU_NATIVE_FAILURE', 'second failure', 4),
      uncodedToolError('read_file', 'recorded before results carried a code: OLD_TEXT_CODE', 5),
    ];
    const facts = buildCompactionHostFacts({
      tasks: [
        makeTask({
          id: 'task-1',
          subject: 'Inspect dark hair pixel',
          status: 'blocked',
          statusReason: 'waiting on incompatible capture',
        }),
      ],
      capture: {
        contextId: 'ctx-1',
        replaySessionId: 'rep-1',
        inputId: 'white-hair',
        signedEntryInputId: 'black-hair',
        signedEntryContextId: 'ctx-entry',
        matchesSignedEntry: false,
        readiness: { state: 'blocked', code: 'GPU_CONTEXT_QUARANTINED', exit: 'agent-recover' },
      },
      journalMessages: journal,
    });

    expect(facts).toContain('task-1 | Inspect dark hair pixel | blocked | waiting on incompatible capture');
    expect(facts).toContain(
      'Capture: context=ctx-1 | replay=rep-1 | input=white-hair | signedEntry=black-hair | signedEntryMatch=no | readiness=blocked | exit=agent-recover (GPU_CONTEXT_QUARANTINED)',
    );
    expect(facts).toContain('gpu | GPU_CAPTURE_OPEN_FAILED | exit=ask-user | count=1 | refs=#1..#1');
    expect(facts).toContain('shell | GPU_NATIVE_FAILURE | exit=- | count=2 | refs=#2..#3');
    expect(facts).toContain('read_file | UNCODED | exit=- | count=1 | refs=#4..#4');
  });

  it('lists a failure from a call a script made like a direct one, at the position of the script result', () => {
    const journal: AgentMessage[] = [
      { role: 'user', content: 'diagnose', timestamp: 1 },
      toolError('gpu', 'GPU_NATIVE_FAILURE', 'Switch blocked on device', 2, {
        runtimeRecovery: { status: 'blocked', code: 'GPU_CAPTURE_OPEN_FAILED', exit: 'ask-user' },
      }),
      toolError('shell', 'GPU_NATIVE_FAILURE', 'first', 3),
      toolError('shell', 'GPU_NATIVE_FAILURE', 'second', 4),
    ];
    const facts = buildCompactionHostFacts({ tasks: [], capture: null, journalMessages: asScriptCalls(journal) });
    expect(facts).toContain('gpu | GPU_CAPTURE_OPEN_FAILED | exit=ask-user | count=1 | refs=#1..#1');
    expect(facts).toContain('shell | GPU_NATIVE_FAILURE | exit=- | count=2 | refs=#1..#1');
    expect(facts).not.toContain('tool_script');
  });

  it('states the last closing review that left work owed and drops it once a later declaration is accepted', () => {
    const turnComplete = (timestamp: number, closingReview: Record<string, unknown>): ToolResultMessage => ({
      role: 'toolResult',
      toolCallId: `call-${timestamp}`,
      toolName: 'turn_complete',
      content: [{ type: 'text', text: 'Turn completion not accepted: completed.' }],
      isError: false,
      details: { disposition: 'completed', closingReview: { reused: false, ...closingReview } },
      timestamp,
    });
    const rejected = turnComplete(2, {
      verdict: 'reject',
      basis: 'The white dot was never confirmed by an A/B/A comparison.',
      action: { kind: 'investigate', instruction: 'Run A/B/A on the white dot pixel.' },
    });
    const facts = (journalMessages: AgentMessage[]) =>
      buildCompactionHostFacts({ tasks: [], capture: null, journalMessages });

    expect(facts([{ role: 'user', content: 'diagnose', timestamp: 1 }, rejected])).toContain(
      'Closing review: not accepted for completed; the declaration is not in effect | basis: The white dot was never confirmed by an A/B/A comparison. | required: investigate — Run A/B/A on the white dot pixel. | ref=#1',
    );
    expect(facts([rejected, turnComplete(3, { verdict: 'accept', basis: 'Confirmed.' })])).toBe('');
  });

  it('omits failure section when journal contains no tool failures and enforces the entry and token bounds', () => {
    expect(
      buildCompactionHostFacts({
        tasks: [],
        capture: null,
        journalMessages: [{ role: 'user', content: 'plain text session', timestamp: 1 }],
      }),
    ).toBe('');

    const cleanWithTask = buildCompactionHostFacts({
      tasks: [makeTask({ id: 't-plain', subject: 'Inspect notes', status: 'in_progress' })],
      capture: null,
      journalMessages: [{ role: 'user', content: 'plain text session', timestamp: 1 }],
    });
    expect(cleanWithTask).toContain('t-plain | Inspect notes | in_progress');
    expect(cleanWithTask).not.toContain('Capture:');
    expect(cleanWithTask).not.toContain('Tool failures');

    const manyFailures: AgentMessage[] = Array.from({ length: 25 }, (_, i) =>
      toolError('gpu', ERROR_CODES[i]!, `Failed ${i}`, i + 1),
    );
    const manyTasks: TaskRecord[] = Array.from({ length: 200 }, (_, i) =>
      makeTask({
        id: `t-${i}`,
        subject: `Subject ${'x'.repeat(70)}`,
        status: i < 190 ? 'completed' : 'in_progress',
        updatedAt: i,
      }),
    );
    const bounded = buildCompactionHostFacts({
      tasks: manyTasks,
      capture: null,
      journalMessages: manyFailures,
    });
    expect(bounded).not.toContain(`| ${ERROR_CODES[0]} |`);
    expect(bounded).toContain(`| ${ERROR_CODES[24]} |`);
    expect(bounded).toContain('older omitted');
    expect(Math.ceil(bounded.length / 4)).toBeLessThanOrEqual(HOST_FACTS_MAX_TOKENS);
  });

  it('writes the open investigation work itself and keeps it when tasks are trimmed to fit', () => {
    const openWork = {
      frontier: { checkpointId: 'cp-2', text: 'Separate the normal lighting term from the\nvalue amplification.' },
      challenges: [
        { challengeId: 'ch-1', target: 'claim c-7', followUp: 'Replay the counterfactual with the term removed.' },
      ],
      omittedChallenges: 3,
    };
    const facts = buildCompactionHostFacts({ tasks: [], openWork, capture: null, journalMessages: [] });
    expect(facts).toContain(
      '- Next check (checkpoint cp-2): Separate the normal lighting term from the value amplification.',
    );
    expect(facts).toContain('- Challenge ch-1 | on claim c-7 | Replay the counterfactual with the term removed.');
    expect(facts).toContain('- 3 more open Challenges; investigation_list kind=challenge lists them');

    const manyTasks: TaskRecord[] = Array.from({ length: 300 }, (_, i) =>
      makeTask({ id: `t-${i}`, subject: `Subject ${'x'.repeat(70)}`, status: 'completed', updatedAt: i }),
    );
    const bounded = buildCompactionHostFacts({ tasks: manyTasks, openWork, capture: null, journalMessages: [] });
    expect(bounded).toContain('older omitted');
    expect(bounded).toContain('- Challenge ch-1');
    expect(bounded).toContain('Next check (checkpoint cp-2)');
    expect(Math.ceil(bounded.length / 4)).toBeLessThanOrEqual(HOST_FACTS_MAX_TOKENS);
    expect(buildCompactionHostFacts({ tasks: [], openWork: null, capture: null, journalMessages: [] })).toBe('');
  });
});
