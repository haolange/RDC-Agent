import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAppSettingsStore } from '../../../../stores/appSettingsStore';
import {
  PERMISSION_RULE_GROUPS,
  rowsFromRules,
  rulesFromRows,
  sameRules,
  type PermissionRuleGroup,
  type CustomPermissionRules,
  type PermissionRuleKind,
  type PermissionRuleRow,
} from './customPermissionRules';

export type CustomPermissionSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

export interface CustomPermissionDraft {
  saved: CustomPermissionRules;
  rows: PermissionRuleRow[];
  dirty: boolean;
  /** Rule groups whose lists differ from what is saved. */
  dirtyGroups: PermissionRuleGroup[];
  status: CustomPermissionSaveStatus;
  addRow: (kind: PermissionRuleKind) => number;
  updateRow: (id: number, patch: Partial<Pick<PermissionRuleRow, 'kind' | 'value'>>) => void;
  removeRow: (id: number) => void;
  save: () => void;
}

/**
 * The policy page's custom-rule draft. It lives with the page, so leaving a rule list for the summary and coming
 * back keeps unsaved rows; typed text (spaces included) stays as typed until save trims it.
 */
export function useCustomPermissionDraft(): CustomPermissionDraft {
  const permissions = useAppSettingsStore((state) => state.settings.agentRuntime.permissions);
  const persist = useAppSettingsStore((state) => state.setCustomPermissionRules);
  const saved = useMemo<CustomPermissionRules>(
    () => ({
      readableRoots: permissions.readableRoots,
      writableRoots: permissions.writableRoots,
      allowedCommandPrefixes: permissions.allowedCommandPrefixes,
      deniedCommandPrefixes: permissions.deniedCommandPrefixes,
    }),
    [permissions],
  );
  const lastId = useRef(0);
  const nextId = useCallback(() => (lastId.current += 1), []);
  const [rows, setRows] = useState<PermissionRuleRow[]>(() => rowsFromRules(saved, nextId));
  const [status, setStatus] = useState<CustomPermissionSaveStatus>('idle');
  // The main process confirms (and normalises: resolved paths, Windows separators) what it stores. The store shows
  // the draft optimistically first and main's answer before the save resolves, so the rows take the confirmed
  // lists once the save has resolved, never on the optimistic echo.
  const resyncOnSave = useRef(false);
  const [savedRound, setSavedRound] = useState(0);
  useEffect(() => {
    if (!resyncOnSave.current) return;
    resyncOnSave.current = false;
    setRows(rowsFromRules(saved, nextId));
  }, [saved, nextId, savedRound]);
  const draftRules = rulesFromRows(rows);
  const dirty = !sameRules(draftRules, saved);
  const dirtyGroups = (Object.keys(PERMISSION_RULE_GROUPS) as PermissionRuleGroup[]).filter((group) =>
    PERMISSION_RULE_GROUPS[group].some((kind) => draftRules[kind].join('\n') !== saved[kind].join('\n')),
  );

  const edit = useCallback((change: (current: PermissionRuleRow[]) => PermissionRuleRow[]) => {
    setStatus('idle');
    setRows(change);
  }, []);

  const addRow = useCallback(
    (kind: PermissionRuleKind) => {
      const id = nextId();
      edit((current) => [...current, { id, kind, value: '' }]);
      return id;
    },
    [edit, nextId],
  );

  const updateRow = useCallback(
    (id: number, patch: Partial<Pick<PermissionRuleRow, 'kind' | 'value'>>) =>
      edit((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row))),
    [edit],
  );

  const removeRow = useCallback((id: number) => edit((current) => current.filter((row) => row.id !== id)), [edit]);

  const save = useCallback(() => {
    setStatus('saving');
    void persist(rulesFromRows(rows))
      .then(() => {
        resyncOnSave.current = true;
        setSavedRound((round) => round + 1);
        setStatus('saved');
      })
      .catch(() => setStatus('error'));
  }, [persist, rows]);

  return { saved, rows, dirty, dirtyGroups, status, addRow, updateRow, removeRow, save };
}
