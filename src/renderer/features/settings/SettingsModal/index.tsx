import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../../../ui/Icon';
import { ProductLogo } from '../../../ui/ProductLogo';
import { useAppSettingsStore } from '../../../stores/appSettingsStore';
import { IconButton } from '../../../ui/IconButton';
import { UnsavedChangesDialog } from '../../../ui/UnsavedChangesDialog';
import { ModalLayer } from '../../../ui/ModalLayer';
import { useSettingsNavigationStore } from '../../../stores/settingsNavigationStore';
import { motionScrollBehavior } from '../../../lib/motion';
import { resolveTheme } from '../../../lib/resolvedTheme';
import { useSettingsModal } from './useSettingsModal';
import { ProviderConnectDialog } from './sections/ProviderConnectDialog';
import { SettingsCenterNav } from './SettingsCenterNav';
import { useRdcRuntimeOverview } from './useRdcRuntimeOverview';
import { useSettingsNavigation } from './useSettingsNavigation';
import { SettingsPageContent } from './SettingsPageContent';
import './SettingsModal.css';
import type { AppSettings } from '@shared/types/settings';

interface SettingsModalProps {
  open: boolean;
  settings: AppSettings;
  onClose: () => void;
}

/** Mounted while closed (drafts survive reopening); memoized so a closed modal does not re-render with App. */
export const SettingsModal = React.memo<SettingsModalProps>(({ open, settings, onClose }) => {
  const modal = useSettingsModal(open, settings);
  const systemTheme = useAppSettingsStore((state) => state.systemTheme);
  const theme = resolveTheme(settings.appearance.theme, systemTheme);
  const panelRef = useRef<HTMLDivElement>(null);
  const runtime = useRdcRuntimeOverview(open);
  const [resourceScope, setResourceScope] = useState<'user' | 'project'>('user');
  const [searchTarget, setSearchTarget] = useState<string>();
  const agentRequest = useSettingsNavigationStore((state) => state.agentRequest);
  const sectionRequest = useSettingsNavigationStore((state) => state.sectionRequest);
  const clearSectionRequest = useSettingsNavigationStore((state) => state.clearSectionRequest);
  const clearAgentRequest = useSettingsNavigationStore((state) => state.clearAgentRequest);
  const {
    t,
    activeSection,
    setActiveSection,
    sections,
    connectionDraft,
    setConnectionDraft,
    getResolvedProviderLabel,
    connectionProvider,
    updateConnectionDraft,
    updateConnectionModelPreference,
    connectionNeedsCredentials,
    connectionNeedsBaseUrl,
    connectionHasFreshTest,
    connectionAccountConnected,
    connectionDevicePending,
    handleTestProviderDraft,
    handleSaveProviderConnection,
    handleStartAccountLogin,
  } = modal;

  const { pendingLeave, keepEditing, discardAndLeave, guardLeave, requestClose, setResourceDraftDirty } =
    useSettingsNavigation(modal, settings, onClose);

  const closeSurface = useCallback(() => {
    if (connectionDraft) {
      setConnectionDraft(null);
      return;
    }
    requestClose();
  }, [connectionDraft, requestClose, setConnectionDraft]);

  // A service's panel opens over the card grid; closing it returns to the grid.
  const providerDialog =
    connectionDraft && connectionProvider ? (
      <ProviderConnectDialog
        connectionDraft={connectionDraft}
        connectionProvider={connectionProvider}
        getResolvedProviderLabel={getResolvedProviderLabel}
        connectionAccountConnected={connectionAccountConnected}
        connectionDevicePending={connectionDevicePending}
        connectionNeedsCredentials={connectionNeedsCredentials}
        connectionNeedsBaseUrl={connectionNeedsBaseUrl}
        connectionHasFreshTest={connectionHasFreshTest}
        onClose={() => setConnectionDraft(null)}
        onUpdateConnectionDraft={updateConnectionDraft}
        onModelChange={updateConnectionModelPreference}
        onTest={handleTestProviderDraft}
        onSave={handleSaveProviderConnection}
        onStartAccountLogin={handleStartAccountLogin}
      />
    ) : null;

  useEffect(() => {
    if (!open) return;
    panelRef.current?.scrollTo({ top: 0, left: 0 });
  }, [activeSection, open]);

  useEffect(() => {
    if (!open || !searchTarget) return;
    const target = panelRef.current?.querySelector<HTMLElement>(`[data-settings-search="${searchTarget}"]`);
    if (target) {
      const disclosure = target.closest('details');
      if (disclosure) disclosure.open = true;
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'center', behavior: motionScrollBehavior() });
    }
    setSearchTarget(undefined);
  }, [open, searchTarget]);

  useEffect(() => {
    if (open && agentRequest) setActiveSection('agents');
  }, [open, agentRequest, setActiveSection]);
  useEffect(() => {
    if (!open || !sectionRequest) return;
    setActiveSection(sectionRequest.section);
    clearSectionRequest(sectionRequest.sequence);
  }, [open, sectionRequest, setActiveSection, clearSectionRequest]);

  const activeSectionMeta = sections.find((section) => section.id === activeSection);

  return (
    <ModalLayer
      open={open}
      onClose={closeSurface}
      onDismiss={requestClose}
      overlayClassName="settings-modal-backdrop"
      className="settings-modal settings-center"
      data-testid="settings-modal"
      aria-labelledby="settings-modal-title"
      onClick={(event) => event.stopPropagation()}
      after={
        <>
          {pendingLeave ? (
            <UnsavedChangesDialog
              title={t('settings.unsavedExitTitle')}
              message={t('settings.unsavedExitMessage')}
              keepEditingLabel={t('settings.keepEditing')}
              discardLabel={t('settings.discardChanges')}
              onKeepEditing={keepEditing}
              onDiscard={discardAndLeave}
            />
          ) : null}
          {providerDialog}
        </>
      }
    >
      <div className="settings-center-sidebar">
        <div className="settings-center-brand">
          <ProductLogo accent={settings.appearance.chromeThemes[theme].accent} />
          <div className="settings-center-brand-copy">
            <div className="settings-center-brand-title">RDC-Agent</div>
            <div className="settings-center-brand-subtitle">{t('settings.title')}</div>
          </div>
        </div>

        <SettingsCenterNav
          sections={sections}
          activeSection={activeSection}
          onSelectSection={(section, target) => {
            if (section === activeSection) {
              setSearchTarget(target);
              return;
            }
            guardLeave(() => {
              if (section !== 'agents') clearAgentRequest();
              setActiveSection(section);
              setSearchTarget(target);
            });
          }}
          providers={[...modal.accountProviders, ...modal.providerCatalog].map((provider) => ({
            id: provider.id,
            label: modal.getResolvedProviderLabel(provider),
            open: () =>
              guardLeave(() => {
                setActiveSection('models');
                modal.openProviderConnection(provider);
              }),
          }))}
        />
      </div>

      <div className="settings-center-content">
        <div className="settings-modal-header">
          <div className="settings-modal-heading">
            <div className="settings-modal-title" id="settings-modal-title">
              {activeSectionMeta?.label}
            </div>
            {activeSectionMeta ? <p className="settings-modal-subtitle">{activeSectionMeta.subtitle}</p> : null}
          </div>
          <IconButton className="settings-modal-close" label={t('settings.close')} onClick={requestClose}>
            <Icon name="close" size={16} />
          </IconButton>
        </div>

        <div ref={panelRef} className="settings-center-panel scrollbar-thin" data-testid="settings-center-panel">
          <SettingsPageContent
            modal={modal}
            settings={settings}
            runtime={runtime}
            resourceScope={resourceScope}
            setResourceScope={setResourceScope}
            setResourceDraftDirty={setResourceDraftDirty}
          />
        </div>
      </div>
    </ModalLayer>
  );
});
SettingsModal.displayName = 'SettingsModal';

export default SettingsModal;
