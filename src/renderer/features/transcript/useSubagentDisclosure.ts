import React from 'react';
import { useWorkspaceValue } from '../../hooks/useWorkspaceValue';

type Fold = 'expanded' | 'workOpen' | 'finalOpen' | 'factsOpen' | 'constraintsOpen';
type Disclosure = Record<Fold, boolean>;

const empty: Disclosure = {
  expanded: false,
  workOpen: false,
  finalOpen: false,
  factsOpen: false,
  constraintsOpen: false,
};
const states = new Map<string, Disclosure>();
const MAX_REMEMBERED = 300;

export function useSubagentDisclosure(sessionId: string | null | undefined, parentToolCallId: string) {
  const key = `${sessionId ?? ''}\u0000${parentToolCallId}`;
  const [saved, save] = useWorkspaceValue<string>('child:' + key, '');
  const [local, setState] = React.useState<Disclosure>(() => states.get(key) ?? empty);
  const state = React.useMemo(
    () =>
      saved
        ? {
            expanded: saved[0] === '1',
            workOpen: saved[1] === '1',
            finalOpen: saved[2] === '1',
            factsOpen: saved[3] === '1',
            constraintsOpen: saved[4] === '1',
          }
        : local,
    [saved, local],
  );
  const remember = React.useCallback(
    (value: Disclosure) =>
      save(
        [value.expanded, value.workOpen, value.finalOpen, value.factsOpen, value.constraintsOpen].map(Number).join(''),
      ),
    [save],
  );
  const current = React.useRef(state);
  React.useEffect(() => {
    const next = states.get(key) ?? empty;
    current.current = next;
    setState(next);
  }, [key]);
  React.useLayoutEffect(() => {
    current.current = state;
  }, [state]);
  const toggle = React.useCallback(
    (fold: Fold) => {
      const next = { ...current.current, [fold]: !current.current[fold] };
      current.current = next;
      remember(next);
      states.delete(key);
      states.set(key, next);
      if (states.size > MAX_REMEMBERED) states.delete(states.keys().next().value!);
      setState(next);
    },
    [key, remember],
  );
  const openCard = React.useCallback(
    (running: boolean) => {
      const previous = current.current;
      const next = {
        ...previous,
        expanded: !previous.expanded,
        workOpen: !previous.expanded && running && !states.has(key) && !saved ? true : previous.workOpen,
      };
      current.current = next;
      remember(next);
      states.delete(key);
      states.set(key, next);
      if (states.size > MAX_REMEMBERED) states.delete(states.keys().next().value!);
      setState(next);
    },
    [key, remember, saved],
  );
  return { ...state, toggle, openCard };
}
