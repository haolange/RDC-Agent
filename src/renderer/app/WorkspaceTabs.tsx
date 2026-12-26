import { useLayoutEffect, useRef, useState } from 'react';
import { workspaceKey } from '@shared/types/sessionWorkspace';
import { useI18n } from '../i18n';
import { closeTab, useWorkspaceStore } from '../stores/workspaceStore';
import { ReadingInTab, type WorkspaceActions } from '../lib/workspace';
import { motionScrollBehavior, prefersReducedMotion } from '../lib/motion';
import { DocumentReaderSheet } from '../patterns/DocumentReader/DocumentReaderHost';
import { InvestigationReaderSheet } from '../patterns/investigation/InvestigationReaderSheet';
import { ChatSurface } from '../patterns/investigation/ChatSurface';
import { PlainButton } from '../ui/PlainButton';
import { Menu } from '../ui/Menu';
import { IconButton } from '../ui/IconButton';
import { Icon } from '../ui/Icon';
import { ReadingSheet } from '../ui/ReadingSheet';
import { UsageTab } from '../patterns/context-panel/ContextPanel';
import { usageTab } from '../patterns/context-panel/contextPanelHost';
import './WorkspaceTabs.css';

const icons = {
  chat: 'background-message',
  context: 'layers',
  record: 'book',
  document: 'file-text',
  surface: 'monitor',
} as const;
const done = () => {};
function useTabs() {
  const tabs = useWorkspaceStore((s) => s.current?.value.tabs);
  const active = useWorkspaceStore((s) => s.current?.value.active ?? 'chat');
  return { tabs: tabs ?? [], active };
}
export function WorkspaceTabs({ actions }: { actions: WorkspaceActions }) {
  const { tabs, active } = useTabs();
  const { t } = useI18n();
  const [menu, setMenu] = useState(false);
  const recent = useWorkspaceStore((s) => s.current?.recent);
  const strip = useRef<HTMLDivElement>(null);
  const origin = useRef<number | null>(null);
  const last = useRef(new Map<string, number>());
  const previous = useRef({ actions, count: tabs.length });
  useLayoutEffect(() => {
    const prior = previous.current;
    previous.current = { actions, count: tabs.length };
    if (prior.actions !== actions || prior.count <= tabs.length) return;
    // A reader's Escape and header close bypass the strip's close button.
    if (document.activeElement !== document.body) return;
    const target =
      strip.current?.querySelector<HTMLElement>('[aria-selected=true]') ??
      document.querySelector<HTMLElement>('.workspace-chat [contenteditable=true],.workspace-chat textarea');
    target?.focus({ preventScroll: true });
  }, [actions, tabs.length]);
  const signature = JSON.stringify(tabs.map(workspaceKey));
  useLayoutEffect(() => {
    const row = strip.current;
    if (!row) {
      last.current.clear();
      return;
    }
    const selected = row.querySelector<HTMLElement>('[aria-selected=true]');
    selected?.scrollIntoView({ behavior: motionScrollBehavior(), block: 'nearest', inline: 'nearest' });
    const positions = new Map<string, number>();
    for (const cell of row.querySelectorAll<HTMLElement>('[data-cell]')) {
      const key = cell.dataset.cell!;
      const prior = last.current.get(key);
      positions.set(key, cell.offsetLeft);
      if (!prefersReducedMotion() && prior !== cell.offsetLeft) {
        cell.animate(
          [
            prior === undefined
              ? { opacity: 0, transform: 'translateY(-5px)' }
              : { transform: 'translateX(' + (prior - cell.offsetLeft) + 'px)' },
            { opacity: 1, transform: 'none' },
          ],
          { duration: 180, easing: 'ease-out' },
        );
      }
    }
    last.current = positions;
  }, [signature, active]);
  if (!tabs.length) return null;
  const items = [
    { id: 'chat', label: t('chat.workspaceChat'), icon: icons.chat },
    ...tabs.map((tab) => ({
      id: workspaceKey(tab),
      icon: icons[tab.kind],
      label:
        tab.kind === 'document'
          ? tab.path.split(/[\\/]/u).pop()!
          : tab.kind === 'context'
            ? t('usageReport.title')
            : tab.kind === 'surface'
              ? (tab.title ?? t('presentation.surface'))
              : tab.title || t('investigationReader.title'),
    })),
  ];
  async function close(id: string) {
    const target = Array.from(strip.current?.querySelectorAll<HTMLElement>('[data-cell]') ?? []).find(
      (cell) => cell.dataset.cell === id,
    );
    if (target?.animate && !prefersReducedMotion()) {
      const exit = target.animate([{ opacity: 1 }, { opacity: 0, transform: 'translateY(-4px)' }], {
        duration: 110,
        easing: 'ease-in',
      });
      await exit.finished.catch(() => undefined);
    }
    const currentEntry = useWorkspaceStore.getState().current;
    if (!currentEntry || currentEntry.actions !== actions) return;
    currentEntry.change((v) => closeTab(v, id));
  }
  function move(from: number, to: number) {
    if (from === to || from < 1 || to < 1 || to > tabs.length) return;
    const sorted = tabs.slice();
    sorted.splice(to - 1, 0, sorted.splice(from - 1, 1)[0]!);
    useWorkspaceStore.getState().current?.change((v) => ({ ...v, tabs: sorted }));
  }
  return (
    <div className="workspace-bar">
      <div
        role="tablist"
        aria-label={t('chat.workspaceLabel')}
        className="workspace-strip"
        ref={strip}
        onWheel={(e) => {
          if (!e.deltaX && strip.current) strip.current.scrollLeft += e.deltaY;
        }}
      >
        {items.map(({ id, label, icon }, index) => (
          <div
            className={'workspace-cell' + (active === id ? ' is-current' : '')}
            data-cell={id}
            key={id}
            draggable={index > 0}
            onDragStart={() => {
              origin.current = index;
            }}
            onDragOver={(e) => {
              if (index && origin.current) e.preventDefault();
            }}
            onDragEnd={() => {
              origin.current = null;
            }}
            onDrop={(e) => {
              if (origin.current) {
                e.preventDefault();
                move(origin.current, index);
                origin.current = null;
              }
            }}
            onAuxClick={(e) => {
              if (index && e.button === 1) close(id);
            }}
          >
            <PlainButton
              className="workspace-tab"
              role="tab"
              aria-selected={active === id}
              tabIndex={active === id ? 0 : -1}
              data-tooltip={label}
              onClick={() => actions.select(id)}
              onKeyDown={(e) => {
                if (e.key === 'Delete' && index) {
                  e.preventDefault();
                  close(id);
                  return;
                }
                const next =
                  e.key === 'Home'
                    ? 0
                    : e.key === 'End'
                      ? items.length - 1
                      : e.key === 'ArrowRight'
                        ? (index + 1) % items.length
                        : e.key === 'ArrowLeft'
                          ? (index + items.length - 1) % items.length
                          : -1;
                if (next < 0) return;
                e.preventDefault();
                if (e.altKey) {
                  move(index, next);
                  return;
                }
                actions.select(items[next]!.id);
                strip.current?.querySelectorAll<HTMLElement>('[role=tab]')[next]?.focus();
              }}
            >
              <Icon name={icon} size={16} />
              <span>{label}</span>
            </PlainButton>
            {index > 0 ? (
              <IconButton size="sm" label={t('chat.workspaceClose', { name: label })} onClick={() => close(id)}>
                <Icon name="close" size={12} />
              </IconButton>
            ) : null}
          </div>
        ))}
      </div>
      <Menu
        label={t('chat.workspaceMenu')}
        open={menu}
        onOpenChange={setMenu}
        align="end"
        items={[
          {
            id: 'new-context',
            label: t('usageReport.title'),
            onSelect: () =>
              tabs.some((tab) => tab.kind === 'context') ? actions.select('context') : actions.open(usageTab()),
          },
          ...(recent && !items.some((item) => item.id === workspaceKey(recent))
            ? [{ id: 'reopen', label: t('chat.workspaceReopen'), onSelect: () => actions.open(recent) }]
            : []),
          { id: 'divider', label: '', type: 'separator' },
          ...items.map(({ id, label }) => ({
            id,
            label,
            type: 'radio' as const,
            checked: id === active,
            onSelect: () => actions.select(id),
          })),
        ]}
        trigger={
          <IconButton size="sm" label={t('chat.workspaceMenu')} data-tooltip={t('chat.workspaceMenu')}>
            <Icon name="plus" size={16} />
          </IconButton>
        }
      />
    </div>
  );
}

export function WorkspaceReader({ actions }: { actions: WorkspaceActions }) {
  const { tabs, active } = useTabs();
  const { t } = useI18n();
  const tab = tabs.find((item) => workspaceKey(item) === active);
  const sessionId = actions.sessionId;
  const props = { open: true, onClose: actions.close, onExited: done };
  if (!tab) return null;
  return (
    <ReadingInTab.Provider key={sessionId + active} value>
      {tab.kind === 'context' ? (
        <UsageTab sessionId={sessionId} onClose={actions.close} />
      ) : tab.kind === 'document' ? (
        <DocumentReaderSheet {...props} request={{ sessionId, path: tab.path }} />
      ) : tab.kind === 'record' ? (
        <InvestigationReaderSheet
          {...props}
          request={{
            sessionId,
            artifactId: tab.artifactId,
            contentHash: tab.contentHash,
            known: { title: tab.title },
            page: tab.page,
            refocusSelector: '',
          }}
        />
      ) : (
        <ReadingSheet {...props} title={tab.title ?? t('presentation.surface')} closeLabel={t('app.closePanel')}>
          <ChatSurface link={tab.link} sessionId={sessionId} pageTitle={tab.title} />
        </ReadingSheet>
      )}
    </ReadingInTab.Provider>
  );
}
