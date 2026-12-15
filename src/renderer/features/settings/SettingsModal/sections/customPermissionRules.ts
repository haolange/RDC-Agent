/**
 * Custom permission rules as one editable list per group. Storage stays the four string lists the main process
 * confirms; the list is only the editing shape: one row per entry, typed by its list.
 */
export type PermissionRuleKind = 'readableRoots' | 'writableRoots' | 'allowedCommandPrefixes' | 'deniedCommandPrefixes';

export type CustomPermissionRules = Record<PermissionRuleKind, string[]>;

export const PERMISSION_RULE_GROUPS = {
  files: ['readableRoots', 'writableRoots'],
  commands: ['allowedCommandPrefixes', 'deniedCommandPrefixes'],
} as const satisfies Record<string, readonly PermissionRuleKind[]>;

export type PermissionRuleGroup = keyof typeof PERMISSION_RULE_GROUPS;

export const PERMISSION_RULE_KINDS: readonly PermissionRuleKind[] = [
  ...PERMISSION_RULE_GROUPS.files,
  ...PERMISSION_RULE_GROUPS.commands,
];

export interface PermissionRuleRow {
  id: number;
  kind: PermissionRuleKind;
  value: string;
}

/** One row per stored entry, in storage order, list by list. */
export function rowsFromRules(rules: CustomPermissionRules, nextId: () => number): PermissionRuleRow[] {
  return PERMISSION_RULE_KINDS.flatMap((kind) => rules[kind].map((value) => ({ id: nextId(), kind, value })));
}

/** The stored shape: each row's text trimmed, empty rows dropped, rows kept in their on-screen order. */
export function rulesFromRows(rows: readonly PermissionRuleRow[]): CustomPermissionRules {
  const rules: CustomPermissionRules = {
    readableRoots: [],
    writableRoots: [],
    allowedCommandPrefixes: [],
    deniedCommandPrefixes: [],
  };
  for (const row of rows) {
    const value = row.value.trim();
    if (value) rules[row.kind].push(value);
  }
  return rules;
}

export const sameRules = (left: CustomPermissionRules, right: CustomPermissionRules): boolean =>
  PERMISSION_RULE_KINDS.every(
    (kind) =>
      left[kind].length === right[kind].length && left[kind].every((value, index) => value === right[kind][index]),
  );

/** Saved entries per kind of one group, for the summary row on the policy page. */
export const countsOfGroup = (rules: CustomPermissionRules, group: PermissionRuleGroup): number[] =>
  PERMISSION_RULE_GROUPS[group].map((kind) => rules[kind].length);
