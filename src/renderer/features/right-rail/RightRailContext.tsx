import React, { useState } from 'react';
import { TaskDialog } from '../../ui/TaskDialog';
import { openAppPath } from '../../hooks/appShellBridge';
import { useI18n } from '../../i18n';
import { Button } from '../../ui/Button';
import { InlineError } from '../../ui/InlineError';
import { Icon, type IconName } from '../../ui/Icon';
import { Chevron } from '../../ui/Chevron';
import { CopyDiagnosticsButton } from '../../patterns/CopyDiagnostics';
import type { TaskContextPanelViewModel, TaskContextResource } from '@shared/types/trace';

const RESOURCE_ICONS: Record<TaskContextResource['kind'], IconName> = {
  directory: 'folder',
  mcp: 'plug',
  web: 'web-fetch',
  skill: 'nav-skills',
  attachment: 'attachment',
  reference: 'link',
  file: 'file',
};

const ResourceMark: React.FC<{ resource: TaskContextResource }> = ({ resource }) => (
  <Icon name={RESOURCE_ICONS[resource.kind]} size={14} />
);

function generatedFile(label: string) {
  const name = label.replace(/^[a-f0-9]{24}-/i, '');
  if (/^call_(?:[a-f0-9]{19,20}|[a-f0-9]{32})\.json(?:$|[，。])/i.test(name)) return 'tool';
  if (/^image-[a-f0-9]{8,}\.png$/i.test(name)) return 'image';
  if (/^subagent-(?:subagent-|execution_)[\da-f_-]{12,}\.json$/i.test(name)) return 'agent';
  if (/^invart-[\da-f-]{12,}\.json$/i.test(name)) return 'artifact';
  if (/^rdc-receipt-[\da-f-]{36}\.json$/i.test(name)) return 'receipt';
  if (/^rdc-lifecycle-[\da-f-]{36}\.json$/i.test(name)) return 'replay';
  return null;
}

const ResourceRow: React.FC<{
  autoFocus: boolean;
  resource: TaskContextResource;
  select: (resource: TaskContextResource) => void;
}> = ({ resource, autoFocus, select }) => {
  const { t } = useI18n();
  const kind = t(`control.rightRail.context.kind.${resource.kind}`);
  return (
    <Button
      autoFocus={autoFocus}
      variant="ghost"
      className="right-rail-compact-row"
      data-tooltip={`${kind} · ${resource.label}`}
      onClick={() => select(resource)}
    >
      <span className="right-rail-compact-icon" aria-hidden="true">
        <ResourceMark resource={resource} />
      </span>
      <span className="right-rail-compact-copy">
        <span className="right-rail-compact-title">{resource.label}</span>
        <span className="right-rail-compact-kind">{kind}</span>
      </span>
      <Chevron />
    </Button>
  );
};

function ScopedContext({ task }: { task: TaskContextPanelViewModel }) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  const [visible, setVisible] = useState(50);
  const [detail, setDetail] = useState<TaskContextResource | null>(null);
  const [error, setError] = useState(false);
  const select = (resource: TaskContextResource) => {
    if (resource.path)
      void openAppPath(resource.path).catch(() => {
        setDetail(resource);
        setError(true);
      });
    else {
      setDetail(resource);
      setError(false);
    }
  };
  const rows = (limit: number, focusIndex?: number) =>
    task.resources.slice(0, limit).map((resource, index) => {
      const file = resource.kind === 'file' && generatedFile(resource.label);
      const display = file
        ? {
            ...resource,
            label: t(`control.rightRail.context.generated.${file}`, { count: index + 1 }),
            summary: undefined,
          }
        : resource;
      return <ResourceRow key={resource.id} autoFocus={index === focusIndex} resource={display} select={select} />;
    });
  return (
    <div className="right-rail-context" aria-label={t('control.rightRail.context.resources')}>
      {rows(5)}
      {task.resources.length > 5 && (
        <Button
          variant="ghost"
          size="sm"
          className="right-rail-browse-all"
          onClick={() => {
            setVisible(50);
            setAll(true);
          }}
        >
          {t('control.rightRail.browse.all', { count: task.resources.length })}
        </Button>
      )}
      <TaskDialog
        open={all}
        title={t('control.rightRail.context.title')}
        closeLabel={t('control.rightRail.browse.close')}
        onClose={() => setAll(false)}
        dataTestId="context-list"
      >
        {rows(visible, visible - 50 || undefined)}
        {visible < task.resources.length && (
          <Button variant="ghost" size="sm" onClick={() => setVisible((value) => value + 50)}>
            {t('control.rightRail.browse.more')}
          </Button>
        )}
      </TaskDialog>
      <TaskDialog
        open={Boolean(detail)}
        title={detail?.label ?? ''}
        description={detail?.summary}
        closeLabel={t('control.rightRail.browse.close')}
        onClose={() => setDetail(null)}
        size="sm"
        headerActions={
          detail && (
            <CopyDiagnosticsButton
              testId="right-rail-context-copy-diagnostics"
              facts={[
                { label: 'ID', value: detail.id },
                { label: t('control.replay.inputPath'), value: detail.path },
                { label: t('control.rightRail.context.kind.reference'), value: detail.url },
              ]}
            />
          )
        }
      >
        {error && <InlineError>{t('control.rightRail.browse.error')}</InlineError>}
      </TaskDialog>
    </div>
  );
}
export const RightRailContext: React.FC<{ task: TaskContextPanelViewModel }> = ({ task }) => (
  <ScopedContext key={`${task.projectId}:${task.sessionId}`} task={task} />
);
export default RightRailContext;
