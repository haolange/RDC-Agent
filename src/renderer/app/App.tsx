import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { DebuggerPage } from '../features/transcript/DebuggerPage';
import { UserMenu } from '../shell/UserMenu';
import { TitleBar } from '../shell/TitleBar';
import { ComposerTurnControlsProvider } from '../features/composer/ComposerTurnControlsContext';
import { useComposer } from '../features/composer/useComposer';
import { AppShell } from '../shell/AppShell';
import { WindowControls } from '../shell/TitleBar/WindowControls';
import { useLayoutStore } from '../stores/layoutStore';
import { attachWorkspace } from '../stores/workspaceStore';
import { useElectronApi } from '../hooks/useElectronApi';
import { notify as workspaceNotice } from '../stores/notificationStore';
import { useProjectStore } from '../stores/projectStore';
import { useCurrentSessionView } from '../stores/sessionRecordStore';
import { useSessionStore } from '../stores/sessionStore';
import { useAppSettingsStore } from '../stores/appSettingsStore';
import { useTerminalStore } from '../stores/terminalStore';
import { useI18n } from '../i18n';
import { useComposerAgentId } from '../hooks/useComposerAgentId';
import { useWindowControls } from '../hooks/useWindowControls';
import { ProductLogo } from '../ui/ProductLogo';
import { resolveTheme } from '../lib/resolvedTheme';
import { useSettingsNavigationStore } from '../stores/settingsNavigationStore';
import { WorkbenchUtilities } from './WorkbenchUtilities';
import { resolveActiveChrome } from './theme/applyChromeTheme';
import { useIpcEventBridge, useSyncCapturesFromSnapshot } from './bootstrap/useIpcEventBridge';
import { useAppBootstrap } from './bootstrap/useAppBootstrap';
import { useWorkbenchLayout } from './useWorkbenchLayout';
import { WorkbenchShell } from './WorkbenchShell';
import { AppProviders } from './AppProviders';
import { NotificationToast } from './NotificationToast';
import { CommandPaletteController } from './CommandPaletteController';

const KnowledgeCenterModal = lazy(() => import('../features/knowledge/KnowledgeCenterModal'));
const SettingsModal = lazy(() =>
  import('../features/settings/SettingsModal').then((module) => ({ default: module.SettingsModal })),
);

function DeferredOverlay({ open, children }: { open: boolean; children: React.ReactNode }) {
  const [visited, setVisited] = useState(false);
  useEffect(() => {
    if (open) setVisited(true);
  }, [open]);
  return open || visited ? <Suspense fallback={null}>{children}</Suspense> : null;
}

const WorkbenchApp: React.FC = () => {
  const { t } = useI18n();
  const [isLoading, setIsLoading] = useState(true);
  const [, setConnectionStatus] = useState<'connected' | 'degraded' | 'offline'>('offline');
  const [windowMaximized, setWindowMaximized] = useState(false);
  const [userMenuAnchor, setUserMenuAnchor] = useState<{ element: HTMLButtonElement; rect: DOMRect } | null>(null);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [knowledgeCenterOpen, setKnowledgeCenterOpen] = useState(false);
  const [shellReady, setShellReady] = useState(false);
  const agentSettingsRequest = useSettingsNavigationStore((state) => state.agentRequest);
  const settingsSectionRequest = useSettingsNavigationStore((state) => state.sectionRequest);
  const clearAgentSettingsRequest = useSettingsNavigationStore((state) => state.clearAgentRequest);
  const closeSettingsModal = useCallback(() => {
    clearAgentSettingsRequest();
    setSettingsModalOpen(false);
  }, [clearAgentSettingsRequest]);

  useEffect(() => {
    if (agentSettingsRequest || settingsSectionRequest) setSettingsModalOpen(true);
  }, [agentSettingsRequest, settingsSectionRequest]);

  const currentProject = useProjectStore((state) => state.currentProject);
  const currentRun = useSessionStore((state) => state.currentRun);
  const toggleLeftSidebar = useLayoutStore((state) => state.toggleLeftSidebar);
  const toggleRightPanel = useLayoutStore((state) => state.toggleRightPanel);

  const settings = useAppSettingsStore((state) => state.settings);
  const systemTheme = useAppSettingsStore((state) => state.systemTheme);

  const resolvedTheme = resolveTheme(settings.appearance.theme, systemTheme);
  const nickname = settings.profile.nickname || t('sidebar.userName');
  const avatarPath = settings.profile.avatarPath;

  const layout = useWorkbenchLayout(!isLoading);
  const isTerminalOpen = useTerminalStore((state) => state.isOpen);
  const toggleTerminalOpen = useTerminalStore((state) => state.toggleOpen);
  const activityEntries = useTerminalStore((state) => state.entries);

  const hasActiveDebugRun = Boolean(
    currentRun &&
    ['planning', 'awaiting_input', 'awaiting_approval', 'queued', 'running', 'stopping'].includes(currentRun.status),
  );

  const syncCapturesFromSnapshot = useSyncCapturesFromSnapshot();
  const handleToggleLeftSidebar = useCallback(() => {
    if (layout.isLeftDrawerMode) {
      layout.closeRightRailDrawer();
      layout.toggleLeftDrawer();
      return;
    }
    layout.animateColumns();
    void toggleLeftSidebar();
  }, [layout, toggleLeftSidebar]);

  const workspaceId = useProjectStore((state) => state.currentSessionId);
  const workspaceApi = useElectronApi()?.session;
  useLayoutEffect(() => {
    if (workspaceId && workspaceApi?.readWorkspace)
      return attachWorkspace(workspaceId, workspaceApi, (e) => workspaceNotice.failure(e, t, 'chat.workspaceFailed'));
  }, [workspaceId, workspaceApi, t]);
  const composer = useComposer({
    effectiveLeftCollapsed: layout.effectiveLeftCollapsed,
    leftToggleDisabled: layout.leftToggleDisabled,
    toggleLeftSidebar: handleToggleLeftSidebar,
    openSettings: () => setSettingsModalOpen(true),
  });

  useAppBootstrap({
    setIsLoading,
    setConnectionStatus,
    shellReady,
    setShellReady,
    setWindowMaximized,
    resolvedTheme,
  });

  useIpcEventBridge({
    syncCapturesFromSnapshot,
    setSettingsModalOpen,
    setWindowMaximized,
    t,
  });

  const activityAlertSeverity = activityEntries.some((entry) => entry.severity === 'error')
    ? 'error'
    : activityEntries.some((entry) => entry.severity === 'warning')
      ? 'warning'
      : hasActiveDebugRun
        ? 'running'
        : null;

  const leftPanelCollapsed = layout.isLeftDrawerMode ? !layout.isLeftDrawerOpen : layout.effectiveLeftCollapsed;
  const rightPanelCollapsed = layout.isRightRailDrawerMode
    ? !layout.isRightRailDrawerOpen
    : layout.effectiveRightCollapsed;
  const leftPanelToggleLabel = leftPanelCollapsed ? t('app.leftSidebarExpand') : t('app.leftSidebarCollapse');
  const rightPanelToggleLabel = rightPanelCollapsed ? t('app.rightPanelExpand') : t('app.rightPanelCollapse');
  const handleToggleRightRail = useCallback(() => {
    if (layout.isRightRailDrawerMode) {
      layout.closeLeftDrawer();
      layout.toggleRightRailDrawer();
      return;
    }
    layout.animateColumns();
    void toggleRightPanel();
  }, [layout, toggleRightPanel]);

  const { handleWindowMinimize, handleWindowToggleMaximize, handleWindowClose } = useWindowControls(setWindowMaximized);

  if (isLoading) {
    return (
      <div className="loading-screen" role="status" aria-label={t('app.loadingShell')}>
        <div className="loading-titlebar">
          <WindowControls
            maximized={windowMaximized}
            labels={{
              group: t('app.windowControls'),
              minimize: t('app.windowMinimize'),
              maximize: t('app.windowMaximize'),
              restore: t('app.windowRestore'),
              close: t('app.windowClose'),
            }}
            onMinimize={handleWindowMinimize}
            onToggleMaximize={handleWindowToggleMaximize}
            onClose={handleWindowClose}
          />
        </div>
        <ProductLogo className="loading-logo" accent={resolveActiveChrome(settings.appearance, resolvedTheme).accent} />
        <div className="loading-bar" />
      </div>
    );
  }

  return (
    <AppProviders>
      <AppShell
        titleBar={
          <TitleBar
            utilities={
              <WorkbenchUtilities
                isTerminalOpen={isTerminalOpen}
                activityAlertSeverity={activityAlertSeverity}
                onToggleTerminal={() => toggleTerminalOpen()}
              />
            }
            effectiveLeftCollapsed={leftPanelCollapsed}
            effectiveRightCollapsed={rightPanelCollapsed}
            isRightRailVisible={layout.isRightRailVisible}
            leftToggleDisabled={layout.leftToggleDisabled}
            rightToggleDisabled={layout.rightToggleDisabled}
            leftPanelToggleLabel={leftPanelToggleLabel}
            rightPanelToggleLabel={rightPanelToggleLabel}
            autoCollapsedTitle={t('app.panelAutoCollapsed')}
            windowMaximized={windowMaximized}
            windowControlsLabel={t('app.windowControls')}
            windowMinimizeLabel={t('app.windowMinimize')}
            windowMaximizeLabel={t('app.windowMaximize')}
            windowRestoreLabel={t('app.windowRestore')}
            windowCloseLabel={t('app.windowClose')}
            onToggleLeft={handleToggleLeftSidebar}
            onToggleRight={handleToggleRightRail}
            onMinimize={handleWindowMinimize}
            onToggleMaximize={handleWindowToggleMaximize}
            onClose={handleWindowClose}
            accent={resolveActiveChrome(settings.appearance, resolvedTheme).accent}
          />
        }

        body={
          <WorkbenchShell
            appBodyRef={layout.appBodyRef}
            isResizing={layout.isResizing}
            columnsAnimating={layout.columnsAnimating}
            onColumnsSettled={layout.settleColumns}
            resolvedWidths={layout.resolvedWidths}
            effectiveLeftCollapsed={layout.effectiveLeftCollapsed}
            effectiveRightCollapsed={layout.effectiveRightCollapsed}
            isRightRailVisible={layout.isRightRailVisible}
            isLeftDrawerMode={layout.isLeftDrawerMode}
            isLeftDrawerOpen={layout.isLeftDrawerOpen}
            onCloseLeftDrawer={layout.closeLeftDrawer}
            isRightRailDrawerMode={layout.isRightRailDrawerMode}
            isRightRailDrawerOpen={layout.isRightRailDrawerOpen}
            onCloseRightRailDrawer={layout.closeRightRailDrawer}
            isTerminalOpen={isTerminalOpen}
            bothSidebarsCollapsed={layout.bothSidebarsCollapsed}
            workbenchRailMaxWidth={layout.workbenchRailMaxWidth}
            nickname={nickname}
            avatarPath={avatarPath}
            composer={composer}
            showMainPromptBar={Boolean(currentProject)}
            mainPage={<DebuggerPage mode={composer.currentMode} />}
            onOpenKnowledgeCenter={() => setKnowledgeCenterOpen(true)}
            isUserMenuOpen={Boolean(userMenuAnchor)}
            onUserMenuToggle={(event) => {
              const element = event.currentTarget;
              const rect = element.getBoundingClientRect();
              setUserMenuAnchor((current) => (current ? null : { element, rect }));
            }}
            onStartDrag={layout.startDragging}
          />
        }
        overlays={
          <>
            <UserMenu
              anchorRect={userMenuAnchor?.rect ?? null}
              anchorElement={userMenuAnchor?.element ?? null}
              open={Boolean(userMenuAnchor)}
              settings={settings}
              onClose={() => setUserMenuAnchor(null)}
              onOpenSettings={() => {
                setUserMenuAnchor(null);
                setSettingsModalOpen(true);
              }}
            />

            <DeferredOverlay open={settingsModalOpen}>
              <SettingsModal open={settingsModalOpen} settings={settings} onClose={closeSettingsModal} />
            </DeferredOverlay>

            <DeferredOverlay open={knowledgeCenterOpen}>
              <KnowledgeCenterModal open={knowledgeCenterOpen} onClose={() => setKnowledgeCenterOpen(false)} />
            </DeferredOverlay>

            <CommandPaletteController
              onExecute={(cmd) => {
                if (cmd === '/config') {
                  setSettingsModalOpen(true);
                }
              }}
            />

            <NotificationToast />
          </>
        }
      />
    </AppProviders>
  );
};

const App: React.FC = () => {
  const currentSession = useCurrentSessionView();
  const selectedAgentId = useComposerAgentId();
  return (
    <ComposerTurnControlsProvider agentId={selectedAgentId} currentSession={currentSession}>
      <WorkbenchApp />
    </ComposerTurnControlsProvider>
  );
};

export default App;
