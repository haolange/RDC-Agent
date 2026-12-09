import { describe, expect, it } from 'vitest';
import {
  assembleDerivedContextView,
  COMPACTION_HANDOFF_SYSTEM_PROMPT,
  computeContextSourceHash,
  createStructuredHandoffMessage,
  parseModelHandoffSections,
  renderStructuredHandoff,
  serializeHandoffSourceTranscript,
  type ModelHandoffSections,
} from './StructuredHandoffBuilder';
import type { AgentMessage, AssistantMessage } from '../core/types';

const testHandoffSections = (objective: string, extras: Partial<ModelHandoffSections> = {}): ModelHandoffSections => ({
  objective,
  constraints: extras.constraints ?? [],
  progress: extras.progress ?? { done: [], inProgress: [], blocked: [] },
  decisions: extras.decisions ?? [],
  failedAttempts: extras.failedAttempts ?? [],
  nextSteps: extras.nextSteps ?? [],
  criticalContext: extras.criticalContext ?? [objective],
});

const assistant = (): AssistantMessage => ({
  role: 'assistant',
  content: [
    {
      type: 'thinking',
      text: 'private chain detail',
      kind: 'opaque',
      source: 'openai-responses-encrypted',
      visibility: 'hidden',
    },
    { type: 'text', text: 'Decision: inspect D:\\Captures\\scene.rdc next.' },
    { type: 'toolCall', id: 'call-1', name: 'read_file', arguments: { apiKey: 'tool-secret' } },
  ],
  model: 'model',
  provider: 'provider',
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  stopReason: 'toolUse',
  timestamp: 2,
});

describe('StructuredHandoffBuilder', () => {
  it('keeps planning estimates in a prior compressed handoff distinct from original user instructions', () => {
    const transcript = serializeHandoffSourceTranscript([
      { role: 'user', content: '只读调查。', timestamp: 1 },
      {
        role: 'user',
        content: '预计做四次检查。',
        timestamp: 2,
        derivedContext: { viewId: 'view', handoffId: 'handoff', sourceHash: 'source' },
      },
    ]);
    expect(transcript).toContain('[#0 user timestamp:1]\n只读调查。');
    expect(transcript).toContain('[prior-derived-context timestamp:2]\n预计做四次检查。');
  });
  it('serializes a redacted transcript without reasoning artifacts', () => {
    const messages: AgentMessage[] = [
      {
        role: 'user',
        content:
          'Goal: inspect the capture. Must not leak api_key="secret-value" or Authorization: Bearer bearer-secret. TODO: verify output.',
        timestamp: 1,
      },
      assistant(),
      {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'read_file',
        content: [
          { type: 'text', text: 'See https://example.test/result?access_token=url-secret and D:\\Captures\\scene.rdc' },
        ],
        isError: false,
        timestamp: 3,
      },
    ];
    const transcript = serializeHandoffSourceTranscript(messages);
    expect(transcript).not.toContain('secret-value');
    expect(transcript).not.toContain('bearer-secret');
    expect(transcript).not.toContain('url-secret');
    expect(transcript).not.toContain('private chain detail');
    expect(transcript).toContain('REDACTED');
    expect(transcript).toContain('read_file');
    expect(transcript).not.toContain('tool-secret');
    expect(transcript).toContain('[#0 user timestamp:1]');
    expect(transcript).toContain('[#1 assistant timestamp:2]');
    expect(transcript).toContain('[#2 toolResult read_file ok id=call-1 timestamp:3]');
    expect(transcript).toContain('call-1');
  });

  it('heads a host-authored prompt as host, never as the person', () => {
    const transcript = serializeHandoffSourceTranscript([
      { role: 'user', content: 'Keep the hair highlights.', timestamp: 1 },
      {
        role: 'user',
        content: 'Execute the approved Debugger plan as General.',
        hostOrigin: 'host-prompt',
        timestamp: 2,
      },
      { role: 'user', content: [{ type: 'text', text: 'Continue.' }], hostOrigin: 'recovery', timestamp: 3 },
    ]);
    expect(transcript).toContain('[#0 user timestamp:1]');
    expect(transcript).toContain('[#1 host:host-prompt timestamp:2]');
    expect(transcript).toContain('[#2 host:recovery timestamp:3]');
  });

  it('preserves tool-only invocation parameters and separately identifies later user revisions', () => {
    const invocation = {
      ...assistant(),
      content: [
        {
          type: 'toolCall' as const,
          id: 'measure-call',
          name: 'measure',
          arguments: { samples: 7, units: 'ms', variant: 'baseline' },
        },
      ],
    };
    const serialized = serializeHandoffSourceTranscript([
      invocation,
      { role: 'user', content: 'Later correction: do not rename the blue label.', timestamp: 9 },
    ]);
    expect(serialized).toContain('[#0 assistant timestamp:2]');
    expect(serialized).toContain(
      'toolCall measure id=measure-call args={"samples":7,"units":"ms","variant":"baseline"}',
    );
    expect(serialized).toContain('[#1 user timestamp:9]\nLater correction: do not rename the blue label.');
  });

  it('parses model-generated sections and assembles a typed view', () => {
    const messages: AgentMessage[] = [{ role: 'user', content: 'Inspect the capture.', timestamp: 1 }, assistant()];
    const sections = parseModelHandoffSections(
      [
        '## Goal',
        'Inspect the capture.',
        '## Constraints',
        '- Must not leak secrets',
        '## Progress',
        '### Done',
        '- Opened the file',
        '### In Progress',
        '- Reading events',
        '### Blocked',
        '- Need replay device',
        '## Key Decisions',
        '- Use the latest capture',
        '## Errors and Failed Attempts',
        '- First read failed',
        '## Next Steps',
        '- Verify output',
        '## Critical Context',
        '- See D:\\Captures\\scene.rdc',
      ].join('\n'),
    );
    const view = assembleDerivedContextView(messages, {
      scope: 'session',
      sessionId: 'session-1',
      branchId: 'branch-1',
      sourceTurnIds: ['turn-1'],
      retainedTurnIds: ['turn-2'],
      createdAt: 10,

      sections,
    });
    expect(view.handoff.derivation).toBe('model-generated');
    expect(view.handoff.objective).toContain('Inspect the capture');
    expect(view.handoff.progress?.blocked[0]?.text).toContain('replay device');
    expect(view.handoff.failedAttempts?.[0]?.text).toContain('First read failed');
    expect(view.sourceHash).toBe(computeContextSourceHash(messages, ['turn-1']));
    expect(JSON.stringify(view.handoff)).not.toContain('tool-secret');
    expect(JSON.stringify(view.handoff)).not.toContain('private chain detail');
    expect(view.handoff).not.toHaveProperty('resourceRefs');
    const rendered = renderStructuredHandoff(view.handoff);
    expect(rendered).not.toContain('Resources:');
    expect(rendered).not.toContain('- tool-call:');
    expect(rendered).not.toContain('- path:');
    const message = createStructuredHandoffMessage(view);
    expect(message.content).toBe(rendered);
    expect(message.content).toContain('[Derived context; not a user request]');
    expect(message.derivedContext).toEqual({
      viewId: view.viewId,
      handoffId: view.handoff.handoffId,
      sourceHash: view.sourceHash,
    });
  });

  it('preserves generated facts without dropping them to fit a projection', () => {
    const view = assembleDerivedContextView([{ role: 'user', content: 'Objective only', timestamp: 1 }], {
      scope: 'ephemeral',
      createdAt: 1,

      sections: testHandoffSections('Objective only'),
    });
    expect(view.handoff.decisions).toEqual([]);
    expect(view.handoff.constraints).toEqual([]);
    expect(view.handoff.facts).toEqual([{ text: 'Objective only', source: 'assistant' }]);
    expect(view.handoff.openWork).toEqual([]);
    expect(view.handoff).not.toHaveProperty('resourceRefs');
    expect(renderStructuredHandoff(view.handoff)).not.toContain('Resources:');
  });

  it('preserves explicit canonical journal indices while leaving prior derived summaries unindexed and renders host facts directly', () => {
    const priorDerived: AgentMessage = {
      role: 'user',
      content: '[Derived context; not a user request]',
      timestamp: 10,
      derivedContext: { viewId: 'v0', handoffId: 'h0', sourceHash: 's0' },
    };
    const canonical: AgentMessage = { role: 'user', content: 'Follow-up after compaction', timestamp: 20 };
    const transcript = serializeHandoffSourceTranscript([priorDerived, canonical], [null, 42]);
    expect(transcript).toContain('[prior-derived-context timestamp:10]\n[Derived context; not a user request]');
    expect(transcript).toContain('[#42 user timestamp:20]\nFollow-up after compaction');

    const withFacts = assembleDerivedContextView([canonical], {
      scope: 'session',
      sessionId: 's1',
      sections: testHandoffSections('Goal'),
      hostFacts: '[Host facts; authoritative state]\nTasks: t1 | open',
    });
    expect(renderStructuredHandoff(withFacts.handoff)).toContain('[Host facts; authoritative state]\nTasks: t1 | open');
    expect(COMPACTION_HANDOFF_SYSTEM_PROMPT).toContain('lifted by: model | user | host');
    expect(COMPACTION_HANDOFF_SYSTEM_PROMPT).toContain('canonical #N');
    expect(COMPACTION_HANDOFF_SYSTEM_PROMPT).toContain('Hash correctness does not imply current capture');
    expect(COMPACTION_HANDOFF_SYSTEM_PROMPT).toContain('## Critical Context');
  });

  it('keeps Windows paths and nested JSON text unescaped without double-escaping backslashes while preserving redaction', () => {
    const resultMsg: AgentMessage = {
      role: 'toolResult',
      toolCallId: 'call-win',
      toolName: 'read_file',
      content: [
        {
          type: 'text',
          text: 'File: D:\\Captures\\scene.rdc\n{"path":"D:\\\\Captures\\\\scene.rdc","api_key":"secret-token"}',
        },
      ],
      isError: false,
      timestamp: 99,
    };
    const transcript = serializeHandoffSourceTranscript([resultMsg], [123]);
    expect(transcript).toContain('[#123 toolResult read_file ok id=call-win timestamp:99]');
    expect(transcript).toContain('File: D:\\Captures\\scene.rdc');
    expect(transcript).toContain('{"path":"D:\\\\Captures\\\\scene.rdc"');
    expect(transcript).not.toContain('\\\\\\\\Captures');
    expect(transcript).not.toContain('secret-token');
    expect(transcript).toContain('[REDACTED]');
  });
});
