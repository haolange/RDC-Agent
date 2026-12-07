import { useMemo, useState, type ReactNode } from 'react';
import { ContextPanelHostContext, type ContextPanelOpener } from './contextPanelHost';

/** The workbench's side of the context panel: the tool names it shows and the opener its surfaces reach it through. */
export function ContextPanelProvider({
  toolLabel,
  children,
}: {
  toolLabel: (toolName: string) => string;
  children: ReactNode;
}) {
  const [opener, setOpener] = useState<ContextPanelOpener | null>(null);
  const host = useMemo(() => ({ toolLabel, opener, register: setOpener }), [toolLabel, opener]);
  return <ContextPanelHostContext.Provider value={host}>{children}</ContextPanelHostContext.Provider>;
}
