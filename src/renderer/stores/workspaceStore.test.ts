import { describe, expect, it, vi } from 'vitest';
import { sessionWorkspaceSchema, type SessionWorkspace } from '@shared/types/sessionWorkspace';
import { attachWorkspace, closeTab, openTab, useWorkspaceStore } from './workspaceStore';

const blank: SessionWorkspace = { tabs: [], active: 'chat', views: {}, draft: '', steering: '' };
const context = { kind: 'context', pages: [{ kind: 'overview', key: 'overview' }] } as const;
const documentTab = { kind: 'document', path: 'Notes.md' } as const;
const current = () => useWorkspaceStore.getState().current!;
describe('session workspace', () => {
  it('selects an existing tab without duplicating it and closes into the adjacent tab', () => {
    const a = openTab(blank, documentTab);
    const b = openTab(a, { ...context, pages: [...context.pages] });
    const c = openTab(b, documentTab);
    expect(c.tabs).toEqual(b.tabs);
    expect(closeTab(c, c.active)).toEqual(openTab(blank, { ...context, pages: [...context.pages] }));
    expect(closeTab(a, a.active)).toEqual(blank);
    expect(sessionWorkspaceSchema.safeParse({ ...c, tabs: [documentTab, documentTab] }).success).toBe(false);
    expect(sessionWorkspaceSchema.safeParse({ ...blank, active: 'missing' }).success).toBe(false);
    expect(sessionWorkspaceSchema.safeParse({ ...blank, views: { rail: 'unknown' } }).success).toBe(false);
  });
  it('merges input made while reading, then ignores stale callbacks and late reads from another session', async () => {
    const late = Promise.withResolvers<{ workspace: SessionWorkspace; attachments: [] }>();
    const saveWorkspace = vi.fn(async () => {});
    const fail = vi.fn();
    const releaseA = attachWorkspace('a', { readWorkspace: () => late.promise, saveWorkspace }, fail);
    const first = current().actions;
    releaseA();
    const stored = openTab(blank, documentTab);
    const releaseB = attachWorkspace(
      'b',
      { readWorkspace: async () => ({ workspace: stored, attachments: [] }), saveWorkspace },
      fail,
    );
    current().change((v) => ({ ...v, draft: 'new' }));
    expect(saveWorkspace).not.toHaveBeenCalled();
    late.resolve({ workspace: blank, attachments: [] });
    await late.promise;
    first.select('chat');
    expect(current().sessionId).toBe('b');
    expect(saveWorkspace).toHaveBeenCalledExactlyOnceWith('b', { ...stored, draft: 'new' });
    expect(current().value.active).toBe(stored.active);
    expect(fail).not.toHaveBeenCalled();
    releaseB();
  });
  it('keeps the unreadable file intact while allowing changes in memory', async () => {
    const saveWorkspace = vi.fn(async () => {});
    const fail = vi.fn();
    const error = new Error('STORAGE_CORRUPT');
    const release = attachWorkspace(
      's',
      {
        readWorkspace: async () => {
          throw error;
        },
        saveWorkspace,
      },
      fail,
    );
    await Promise.resolve();
    current().actions.open(documentTab);
    expect(current().value.tabs).toEqual([documentTab]);
    expect(saveWorkspace).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith(error);
    release();
  });
});
