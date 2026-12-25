import { useCallback, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { APP_RESIZE_HANDLE_WIDTH } from '@shared/constants/layout';
import { WorkspaceContext, WorkspacePane } from '../lib/workspace';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useProjectStore } from '../stores/projectStore';
import { PlanReaderHost } from '../features/transcript/PlanReaderHost';
import { toolDisplayName } from '../features/transcript/workProcessToolCatalog';
import { DocumentReaderHost } from '../patterns/DocumentReader/DocumentReaderHost';
import { InvestigationReaderHost } from '../patterns/investigation/InvestigationReaderHost';
import { ComposerRequestContext } from '../patterns/composerRequestContext';
import { ContextPanelProvider } from '../patterns/context-panel/ContextPanelProvider';
import { WorkbenchReadingLayoutContext } from '../lib/WorkbenchReadingLayout';
import { RightRail } from '../features/right-rail/RightRail';
import { Sidebar } from '../features/sidebar/Sidebar';
import { TerminalDrawer } from '../features/terminal/TerminalDrawer';
import { Composer } from '../features/composer/Composer';
import { useDynStyle } from '../lib/useDynStyle';
import { isDockedResizeHandleVisible, ResizeHandle } from '../shell/ResizeHandle';
import { useI18n } from '../i18n';
import { WorkspaceTabs, WorkspaceReader } from './WorkspaceTabs';
import { useReadingPosition } from './useReadingPosition';
import { VisualReportPrintHost } from './print/VisualReportPrintHost';
import { WorkbenchPanelDrawer } from './WorkbenchPanelDrawer';
import { SidebarFooter } from './SidebarFooter';
import type { ComposerController } from '../features/composer/useComposer';

type DragSide = 'left' | 'right';

export interface WorkbenchShellProps {
  appBodyRef: RefObject<HTMLDivElement>;
  isResizing: boolean;
  /** A person toggled a sidebar: the columns animate to their new widths, and only then. */
  columnsAnimating: boolean;
  onColumnsSettled: () => void;
  resolvedWidths: { left: number; right: number };
  effectiveLeftCollapsed: boolean;
  effectiveRightCollapsed: boolean;
  isLeftDrawerMode: boolean;
  isLeftDrawerOpen: boolean;
  onCloseLeftDrawer: () => void;
  isRightRailVisible: boolean;
  isRightRailDrawerMode: boolean;
  isRightRailDrawerOpen: boolean;
  onCloseRightRailDrawer: () => void;
  isTerminalOpen: boolean;
  bothSidebarsCollapsed: boolean;
  workbenchRailMaxWidth: string;
  nickname: string;
  avatarPath: string | undefined;
  composer: ComposerController;
  showMainPromptBar: boolean;
  mainPage: ReactNode;
  onOpenKnowledgeCenter: () => void;
  isUserMenuOpen: boolean;
  onUserMenuToggle: (event: React.MouseEvent<HTMLButtonElement>) => void;
  onStartDrag: (side: DragSide, startWidth: number) => (event: React.PointerEvent<HTMLDivElement>) => void;
}

export function WorkbenchShell({
  appBodyRef,
  isResizing,
  columnsAnimating,
  onColumnsSettled,
  resolvedWidths,
  effectiveLeftCollapsed,
  effectiveRightCollapsed,
  isLeftDrawerMode,
  isLeftDrawerOpen,
  onCloseLeftDrawer,
  isRightRailVisible,
  isRightRailDrawerMode,
  isRightRailDrawerOpen,
  onCloseRightRailDrawer,
  isTerminalOpen,
  bothSidebarsCollapsed,
  workbenchRailMaxWidth,
  nickname,
  avatarPath,
  composer,
  showMainPromptBar,
  mainPage,
  onOpenKnowledgeCenter,
  isUserMenuOpen,
  onUserMenuToggle,
  onStartDrag,
}: WorkbenchShellProps) {
  const { t } = useI18n();
  // The context panel names tools as the transcript does; the transcript feature owns those names.
  const toolLabel = useCallback((toolName: string) => toolDisplayName(toolName, t), [t]);
  const current = useProjectStore((s) => s.currentSessionId);
  const actions = useWorkspaceStore((s) => (s.current?.sessionId === current ? s.current.actions : null));
  const reading = useWorkspaceStore((s) =>
    Boolean(s.current && s.current.sessionId === current && s.current.value.active !== 'chat'),
  );
  const [pane, setPane] = useState<HTMLDivElement | null>(null);
  useReadingPosition(pane);
  const workArea = useRef<HTMLElement>(null);
  const [composerShell, setComposerShell] = useState<HTMLDivElement | null>(null);
  const readingLayout = useMemo(
    () => ({
      workArea,
      composerShell,
      layoutRevision: [
        resolvedWidths.left,
        resolvedWidths.right,
        effectiveLeftCollapsed,
        effectiveRightCollapsed,
        isLeftDrawerMode,
        isRightRailDrawerMode,
        isRightRailVisible,
        isTerminalOpen,
        workbenchRailMaxWidth,
      ].join(':'),
    }),
    [
      composerShell,
      resolvedWidths.left,
      resolvedWidths.right,
      effectiveLeftCollapsed,
      effectiveRightCollapsed,
      isLeftDrawerMode,
      isRightRailDrawerMode,
      isRightRailVisible,
      isTerminalOpen,
      workbenchRailMaxWidth,
    ],
  );
  const showDockedRightRail = isRightRailVisible && !isRightRailDrawerMode;
  const showLeftResizeHandle = isDockedResizeHandleVisible(!isLeftDrawerMode, effectiveLeftCollapsed);
  const showRightResizeHandle = isDockedResizeHandleVisible(showDockedRightRail, effectiveRightCollapsed);
  const shellDynStyle = useDynStyle({
    '--left-sidebar-width': `${resolvedWidths.left}px`,
    '--right-panel-width': `${resolvedWidths.right}px`,
    '--left-resize-handle-width': `${showLeftResizeHandle ? APP_RESIZE_HANDLE_WIDTH : 0}px`,
    '--right-resize-handle-width': `${showRightResizeHandle ? APP_RESIZE_HANDLE_WIDTH : 0}px`,
    '--workbench-rail-max-width': workbenchRailMaxWidth,
    '--workbench-inline-mode': bothSidebarsCollapsed ? 'dual-collapsed' : 'sidebar-open',
  });

  const sidebarContent = (
    <>
      <nav className="sidebar-nav">
        <Sidebar collapsed={isLeftDrawerMode ? false : effectiveLeftCollapsed} />
      </nav>
      {(isLeftDrawerMode || !effectiveLeftCollapsed) && (
        <SidebarFooter
          nickname={nickname}
          avatarPath={avatarPath}
          isUserMenuOpen={isUserMenuOpen}
          onCloseLeftDrawer={onCloseLeftDrawer}
          onOpenKnowledgeCenter={onOpenKnowledgeCenter}
          onUserMenuToggle={onUserMenuToggle}
        />
      )}
    </>
  );

  return (
    <WorkbenchReadingLayoutContext.Provider value={readingLayout}>
      <WorkspaceContext.Provider value={actions}>
        <WorkspacePane.Provider value={pane}>
          <ContextPanelProvider toolLabel={toolLabel}>
            <PlanReaderHost>
              <DocumentReaderHost>
                {/* Outside the document reader, which has no Composer to send from, and around the record reader. */}
                <ComposerRequestContext.Provider value={composer.composerRequest}>
                  <VisualReportPrintHost>
                    <InvestigationReaderHost>
                      <div
                        ref={appBodyRef}
                        className={`app-body ${isResizing ? 'is-resizing' : ''} ${isLeftDrawerMode ? 'has-left-drawer' : ''}${columnsAnimating ? ' is-animating-columns' : ''}`}
                        {...shellDynStyle}
                        onTransitionEnd={(event) => {
                          if (event.target === event.currentTarget && event.propertyName === 'grid-template-columns')
                            onColumnsSettled();
                        }}
                      >
                        <aside
                          className={`app-sidebar-left ${effectiveLeftCollapsed ? 'collapsed' : ''}`}
                          data-testid="app-sidebar-left"
                        >
                          {!isLeftDrawerMode ? sidebarContent : null}
                        </aside>

                        {showLeftResizeHandle ? (
                          <ResizeHandle side="left" onDragStart={onStartDrag('left', resolvedWidths.left)} />
                        ) : (
                          <div aria-hidden="true" />
                        )}

                        <main ref={workArea} className={`app-main ${isTerminalOpen ? 'terminal-open' : ''}`}>
                          {actions ? <WorkspaceTabs actions={actions} /> : null}
                          <div className="workspace-page" hidden={!reading} ref={setPane}>
                            {reading && actions ? <WorkspaceReader actions={actions} /> : null}
                          </div>
                          <div className="workspace-chat" hidden={reading}>
                            <div className="main-content">
                              <div className="main-page-shell">{mainPage}</div>
                            </div>
                            {showMainPromptBar && (
                              <div className="main-input-bar">
                                <Composer composer={composer} shellRef={setComposerShell} />
                              </div>
                            )}
                          </div>
                          <TerminalDrawer />
                        </main>

                        {showDockedRightRail && (
                          <>
                            {showRightResizeHandle ? (
                              <ResizeHandle side="right" onDragStart={onStartDrag('right', resolvedWidths.right)} />
                            ) : (
                              <div aria-hidden="true" />
                            )}

                            <aside
                              className={`app-sidebar-right ${effectiveRightCollapsed ? 'collapsed' : ''}`}
                              data-testid="app-sidebar-right"
                            >
                              <div
                                className={`right-panel-body ${effectiveRightCollapsed ? 'collapsed' : ''}`}
                                data-testid="right-rail-scroll"
                              >
                                <RightRail />
                              </div>
                            </aside>
                          </>
                        )}
                        {isLeftDrawerMode ? (
                          <WorkbenchPanelDrawer
                            data-testid="left-navigation-drawer"
                            keepMounted
                            side="left"
                            title={t('sidebar.projects')}
                            closeLabel={t('app.closePanel')}
                            open={isLeftDrawerOpen}
                            onClose={onCloseLeftDrawer}
                          >
                            {sidebarContent}
                          </WorkbenchPanelDrawer>
                        ) : null}
                        {isRightRailVisible && isRightRailDrawerMode ? (
                          <WorkbenchPanelDrawer
                            data-testid="right-rail-drawer"
                            title={t('app.inspector')}
                            closeLabel={t('app.closePanel')}
                            open={isRightRailDrawerOpen}
                            onClose={onCloseRightRailDrawer}
                          >
                            <RightRail />
                          </WorkbenchPanelDrawer>
                        ) : null}
                      </div>
                    </InvestigationReaderHost>
                  </VisualReportPrintHost>
                </ComposerRequestContext.Provider>
              </DocumentReaderHost>
            </PlanReaderHost>
          </ContextPanelProvider>
        </WorkspacePane.Provider>
      </WorkspaceContext.Provider>
    </WorkbenchReadingLayoutContext.Provider>
  );
}
