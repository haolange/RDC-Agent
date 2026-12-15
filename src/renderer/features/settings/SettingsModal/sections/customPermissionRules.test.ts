import { describe, expect, it } from 'vitest';
import { countsOfGroup, rowsFromRules, rulesFromRows, sameRules } from './customPermissionRules';

const rules = {
  readableRoots: ['D:/Captures', 'E:/Shared'],
  writableRoots: ['D:/Out'],
  allowedCommandPrefixes: ['git status'],
  deniedCommandPrefixes: [],
};

describe('custom permission rule rows', () => {
  it('round-trips the stored lists through one row per entry', () => {
    let id = 0;
    const rows = rowsFromRules(rules, () => (id += 1));
    expect(rows.map((row) => row.kind)).toEqual([
      'readableRoots',
      'readableRoots',
      'writableRoots',
      'allowedCommandPrefixes',
    ]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    expect(sameRules(rulesFromRows(rows), rules)).toBe(true);
  });

  it('trims each row and drops empty rows when it builds the stored lists', () => {
    const stored = rulesFromRows([
      { id: 1, kind: 'deniedCommandPrefixes', value: '  rm -rf ' },
      { id: 2, kind: 'deniedCommandPrefixes', value: '   ' },
      { id: 3, kind: 'readableRoots', value: 'C:/A' },
    ]);
    expect(stored).toEqual({
      readableRoots: ['C:/A'],
      writableRoots: [],
      allowedCommandPrefixes: [],
      deniedCommandPrefixes: ['rm -rf'],
    });
  });

  it('moves a row between the two lists of its group by changing its kind', () => {
    const stored = rulesFromRows([{ id: 1, kind: 'writableRoots', value: 'D:/Captures' }]);
    expect(stored.writableRoots).toEqual(['D:/Captures']);
    expect(stored.readableRoots).toEqual([]);
  });

  it('counts saved entries per kind of a group', () => {
    expect(countsOfGroup(rules, 'files')).toEqual([2, 1]);
    expect(countsOfGroup(rules, 'commands')).toEqual([1, 0]);
  });
});
