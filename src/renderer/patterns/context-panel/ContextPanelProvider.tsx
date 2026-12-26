import { type ReactNode } from 'react';
import { ContextPanelHostContext } from './contextPanelHost';

/** The workbench's side of the context panel: the tool names it shows. */
export function ContextPanelProvider({
  toolLabel,
  children,
}: {
  toolLabel: (toolName: string) => string;
  children: ReactNode;
}) {
  return <ContextPanelHostContext.Provider value={toolLabel}>{children}</ContextPanelHostContext.Provider>;
}
