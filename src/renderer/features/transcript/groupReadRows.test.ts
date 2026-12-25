import { expect, it } from 'vitest';
import { groupReadRows } from './groupReadRows';
import { countWorkActions, countFailedActions } from './workProcessSectionModel';
import type { WorkProcessRow } from './workProcessTypes';

type Tool = Extract<WorkProcessRow, { type: 'tool' }>;
const read = (id: string, props: Partial<Tool> = {}): Tool => ({
  id,
  type: 'tool',
  toolName: 'artifact_read',
  family: 'generic',
  groupKind: 'explore',
  status: 'complete',
  target: 'Record',
  icon: 'file',
  category: 'Artifacts',
  verb: 'Read',
  duration: '',
  previewLines: [],
  ...props,
});

it('folds adjacent reads of one kind, preserving every action and leaving failures and distinct results visible', () => {
  const rows = [
    read('a'),
    read('b'),
    read('c', { target: 'Tool output' }),
    read('d', { status: 'error' }),
    read('e'),
    read('f', { bodyText: 'Report ready' }),
    read('g'),
  ];
  const grouped = groupReadRows(rows, 'en');
  expect(grouped[0]).toMatchObject({ type: 'artifactGroup', members: rows.slice(0, 2) });
  expect(grouped.slice(1)).toEqual(rows.slice(2));
  expect(countWorkActions(grouped)).toBe(rows.length);
  expect(countFailedActions(grouped)).toBe(1);
});
