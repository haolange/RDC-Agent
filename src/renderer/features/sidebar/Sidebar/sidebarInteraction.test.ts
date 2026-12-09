// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RenamePopover, type RenamePopoverProps } from './RenamePopover';
import { ProjectGroup } from './ProjectGroup';
import { SessionListItem } from './SessionListItem';
import type { SidebarRowMenuController } from './types';
import type { ProjectRecord, SessionRecord } from '@shared/types/session';

vi.mock('../../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
const project = { projectId: 'project', name: 'Project', rootPath: 'D:\\project' } as ProjectRecord;
const session = { sessionId: 'session', projectId: 'project', title: '会话 Long name' } as SessionRecord;
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('opens the same session actions from right-click, keyboard and ellipsis without activating the session', () => {
  const activate = vi.fn();
  const rename = vi.fn();
  const remove = vi.fn();
  function RowHarness() {
    const [active, setActive] = useState<SidebarRowMenuController['active']>(null);
    return createElement(SessionListItem, {
      project,
      session,
      isSessionRailActive: true,
      onActivate: activate,
      menu: {
        active,
        setActive,
        projectItems: () => [],
        sessionItems: (item) => [
          { id: 'rename', label: 'Rename', onSelect: () => rename(item) },
          { id: 'remove', label: 'Remove', onSelect: () => remove(item) },
        ],
      },
    });
  }

  act(() => root.render(createElement(RowHarness)));
  const row = host.querySelector<HTMLButtonElement>('.session-item-select')!;
  const trigger = host.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
  const menuItems = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  expect(trigger.getAttribute('aria-label')).toContain(session.title);
  expect(row.getAttribute('aria-current')).toBe('true');

  act(() => row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  expect(menuItems().map((item) => item.textContent)).toEqual(['Rename', 'Remove']);
  expect(rename).not.toHaveBeenCalled();
  act(() => menuItems()[0]!.click());
  expect(rename).toHaveBeenCalledExactlyOnceWith(session);

  act(() => row.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true })));
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  act(() => menuItems()[1]!.click());
  expect(remove).toHaveBeenCalledExactlyOnceWith(session);

  act(() => trigger.click());
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(activate).not.toHaveBeenCalled();
  act(() => row.click());
  expect(activate).toHaveBeenCalledExactlyOnceWith(project, session);
  expect(host.querySelector('.is-selected')).not.toBeNull();
});

it('never shows another project session beneath the selected project while its list is changing', () => {
  const otherProject = { projectId: 'other', name: 'Other', rootPath: 'D:\\other' } as ProjectRecord;
  const otherSession = { sessionId: 'other-session', projectId: 'other', title: 'Other session' } as SessionRecord;
  const renderGroup = (selectedProject: ProjectRecord) =>
    createElement(ProjectGroup, {
      project: selectedProject,
      isCurrentProject: true,
      isProjectRailActive: true,
      isExpanded: true,
      projectSessions: [session, otherSession],
      showAllSessions: false,
      rightRailTarget: 'project',
      onProjectSelect: vi.fn(),
      onToggleProjectExpanded: vi.fn(),
      onSessionActivate: vi.fn(),
      menu: { active: null, setActive: vi.fn(), projectItems: () => [], sessionItems: () => [] },
      onToggleShowAll: vi.fn(),
    });

  act(() => root.render(renderGroup(project)));
  expect(host.textContent).toContain(session.title);
  expect(host.textContent).not.toContain(otherSession.title);

  act(() => root.render(renderGroup(otherProject)));
  expect(host.textContent).toContain(otherSession.title);
  expect(host.textContent).not.toContain(session.title);
});

it('focuses/selects a new rename target, preserves editing focus, commits Enter and dismisses outside', () => {
  const close = vi.fn();
  const commit = vi.fn();
  const props: RenamePopoverProps = {
    isBusy: false,
    target: { id: session.sessionId, title: 'Rename', x: 5, y: 10, titleDraft: session.title },
    onDraftChange: vi.fn(),
    onClose: close,
    onCommit: commit,
  };
  act(() => root.render(createElement(RenamePopover, props)));
  const input = host.querySelector('input')!;
  expect(document.activeElement).toBe(input);
  expect(input.selectionEnd).toBe(session.title.length);
  input.setSelectionRange(2, 2);
  act(() => root.render(createElement(RenamePopover, { ...props, target: { ...props.target, x: 20 } })));
  expect(document.activeElement).toBe(input);
  expect(input.selectionStart).toBe(2);
  act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  expect(commit).toHaveBeenCalledOnce();
  act(() => input.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
  expect(close).not.toHaveBeenCalled();
  act(() => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
  expect(close).toHaveBeenCalledOnce();
  act(() => root.render(null));
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(close).toHaveBeenCalledOnce();
});
