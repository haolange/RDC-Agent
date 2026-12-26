import { useLayoutEffect, useRef } from 'react';
import { workspaceKey } from '@shared/types/sessionWorkspace';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { prefersReducedMotion } from '../lib/motion';

export function useReadingPosition(pane: HTMLElement | null) {
  const previous = useRef<{ sessionId: string; page: string }>();
  const actions = useWorkspaceStore((s) => s.current?.actions);
  const active = useWorkspaceStore((s) => s.current?.value.active ?? 'chat');
  const key = useWorkspaceStore((s) => {
    const value = s.current?.value;
    const tab = value?.tabs.find((t) => workspaceKey(t) === value.active);
    return tab ? JSON.stringify(tab) : 'chat';
  });
  useLayoutEffect(() => {
    if (!pane || !actions) {
      previous.current = undefined;
      return;
    }
    const switching = previous.current?.sessionId === actions.sessionId && previous.current.page !== active;
    previous.current = { sessionId: actions.sessionId, page: active };
    const page = key === 'chat' ? pane.nextElementSibling : pane;
    // The collapsing strip already moves the chat edge. Keep the Composer anchored.
    const stripClosing = key === 'chat' && !useWorkspaceStore.getState().current?.value.tabs.length;
    const entrance =
      switching && page?.animate && !prefersReducedMotion()
        ? page.animate(
            [
              { opacity: 0.45, transform: stripClosing ? 'none' : 'translateY(4px)' },
              { opacity: 1, transform: 'none' },
            ],
            { duration: 165, easing: 'ease-out' },
          )
        : undefined;
    if (key === 'chat') return () => entrance?.cancel();
    const id = 'reading:' + key;
    const initial = useWorkspaceStore.getState().current?.value.views[id];
    let target = typeof initial === 'number' ? initial : 0;
    const restore = () => {
      const body = pane.querySelector('.ui-reading-sheet-body');
      if (!body || !target) return;
      body.scrollTop = target;
      if (Math.abs(body.scrollTop - target) < 1) target = 0;
    };
    const observe = new MutationObserver(restore);
    observe.observe(pane, { childList: true, subtree: true });
    const stop = () => {
      target = 0;
    };
    const save = (e: Event) => {
      const body = e.target;
      if (
        body instanceof HTMLElement &&
        body.classList.contains('ui-reading-sheet-body') &&
        !target &&
        body.isConnected &&
        !pane.hidden
      )
        actions.view(id, Math.round(body.scrollTop));
    };
    restore();
    pane.addEventListener('scroll', save, true);
    pane.addEventListener('wheel', stop);
    pane.addEventListener('keydown', stop);
    pane.addEventListener('pointerdown', stop);
    return () => {
      entrance?.cancel();
      observe.disconnect();
      pane.removeEventListener('scroll', save, true);
      pane.removeEventListener('wheel', stop);
      pane.removeEventListener('keydown', stop);
      pane.removeEventListener('pointerdown', stop);
    };
  }, [pane, key, actions, active]);
}
