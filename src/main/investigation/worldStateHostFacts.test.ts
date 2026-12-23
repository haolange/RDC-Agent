import { describe, expect, it } from 'vitest';
import { withHostWorldStateFacts, type ReplayHostFacts } from './worldStateHostFacts';

const facts = (overrides: Partial<ReplayHostFacts> = {}): ReplayHostFacts => ({
  readable: true,
  activeInterventions: 0,
  rolledBack: false,
  ...overrides,
});
const state = (kind: string, validity = 'unknown') => ({ worldStateId: 'ws-1', kind, validity, focus: {} });

describe('WorldState host facts', () => {
  it('records a read-only observation on an untouched replay as a valid baseline and says the host filled it', () => {
    const { record, notes } = withHostWorldStateFacts(state('unknown'), facts());
    expect(record).toMatchObject({ kind: 'baseline', validity: 'valid' });
    expect(notes).toEqual([
      'filled\tkind\tbaseline (0 signed intervention(s) in effect on this replay)',
      'filled\tvalidity\tvalid (every signed receipt on this replay verified)',
    ]);
  });

  it('fills an experiment while an intervention is in effect and a restored baseline after rollback', () => {
    expect(withHostWorldStateFacts(state('unknown'), facts({ activeInterventions: 1 })).record).toMatchObject({
      kind: 'experiment',
    });
    expect(withHostWorldStateFacts(state('unknown'), facts({ rolledBack: true })).record).toMatchObject({
      kind: 'restored_baseline',
    });
    expect(withHostWorldStateFacts(state('baseline', 'valid'), facts({ rolledBack: true }))).toEqual({
      record: state('baseline', 'valid'),
      notes: [],
    });
  });

  it('refuses a kind the active interventions contradict, naming the host state', () => {
    expect(() => withHostWorldStateFacts(state('baseline'), facts({ activeInterventions: 2 }))).toThrow(
      expect.objectContaining({
        code: 'INVESTIGATION_WORLD_STATE_CONFLICT',
        message: expect.stringContaining(
          '2 signed intervention(s) in effect on this replay, so this state is experiment',
        ),
      }),
    );
    expect(() => withHostWorldStateFacts(state('experiment'), facts())).toThrow(
      expect.objectContaining({ code: 'INVESTIGATION_WORLD_STATE_CONFLICT' }),
    );
  });

  it('leaves the record as written when a receipt on the replay could not be verified', () => {
    expect(withHostWorldStateFacts(state('unknown'), facts({ readable: false }))).toEqual({
      record: state('unknown'),
      notes: [],
    });
  });
});
