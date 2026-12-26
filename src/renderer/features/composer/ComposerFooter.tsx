import { ContextUsageIndicator } from '../../patterns/context-panel/ContextUsageIndicator';
import { useComposerSessionContextStore } from '../../stores/composerSessionContextStore';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Spinner } from '../../ui/Spinner';
import { useContextOverview } from './useContextOverview';
import { PermissionModeSelector, PermissionSwitchNotice } from './PermissionModeSelector';
import { ComposerModelEffortControl } from './ComposerModelEffortControl';
import { ComposerAgentMenu } from './ComposerAgentMenu';
import { useComposerMenu } from './useComposerMenuRegistry';
import { useComposerView } from './ComposerControllerContext';

export function ComposerFooter() {
  const { composer, currentSession, transitionLabel } = useComposerView();
  const {
    selectedAgentId,
    preparedTurnContext,
    conversationPreparationPhase,
    isComposerBusy,
    stopPending,
    attachButtonLabel,
    primaryButtonDisabled,
    primaryButtonDescription,
    handlePrimaryStop,
    handleAttachmentSelect,
    handlePromptSend,
  } = composer;
  const overview = useContextOverview(composer);
  const menu = useComposerMenu('usage');
  const handingOff = useComposerSessionContextStore((state) => !!state.handoffSuggestionRequest);
  // From the Stop click until main answers, the button stays Stop and shows that it is stopping.
  const stopSlot = isComposerBusy || stopPending;
  return (
    <>
      <PermissionSwitchNotice />
      <div className="composer-footer-bar" data-testid="composer-footer-bar">
        <div className="composer-toolbar-group composer-toolbar-group-left">
          <IconButton
            className="composer-attach-button"
            data-testid="composer-attach-button"
            size="sm"
            label={attachButtonLabel}
            data-tooltip={attachButtonLabel}
            disabled={isComposerBusy}
            onClick={() => void handleAttachmentSelect()}
          >
            <Icon name="plus" size={14} />
          </IconButton>
          <ComposerAgentMenu />
          <PermissionModeSelector />
        </div>
        <div className="composer-toolbar-group composer-toolbar-group-right">
          <ComposerModelEffortControl
            agentId={selectedAgentId}
            currentSession={currentSession}
            disabled={isComposerBusy}
            prepared={handingOff && conversationPreparationPhase !== 'preparing' ? null : preparedTurnContext}
            preparing={conversationPreparationPhase === 'preparing'}
          />
          <ContextUsageIndicator {...overview} menu={menu} />
          <span role="status" className="composer-transition-announcement">
            {transitionLabel}
          </span>
          <Button
            variant={stopSlot ? 'danger' : 'primary'}
            size="sm"
            className={`chat-send-button${stopPending ? ' is-pending' : ''}`}
            data-testid={stopSlot ? 'debugger-stop-button' : 'debugger-start-button'}
            onClick={() => void (isComposerBusy ? handlePrimaryStop() : handlePromptSend())}
            disabled={primaryButtonDisabled}
            aria-busy={stopPending || undefined}
            aria-label={primaryButtonDescription}
            data-tooltip={[transitionLabel, primaryButtonDescription].filter(Boolean).join(' · ')}
          >
            {stopPending ? (
              <Spinner size="sm" />
            ) : isComposerBusy ? (
              <Icon name="stop" filled />
            ) : (
              <Icon name="arrow-up" />
            )}
          </Button>
        </div>
      </div>
    </>
  );
}
