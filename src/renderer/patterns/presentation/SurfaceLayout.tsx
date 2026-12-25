import { type ReactNode } from 'react';
import { useWorkspaceValue } from '../../hooks/useWorkspaceValue';
import { cn } from '../../lib/cn';
import { Disclosure } from '../../ui/Disclosure';
import { Tabs } from '../../ui/Tabs';
import { usePresentationSurface } from './presentationSurface';
import type { SurfaceNodeView } from '@shared/types/surface';

type LayoutView = Extract<SurfaceNodeView, { type: 'stack' | 'row' | 'grid' | 'card' | 'tabs' | 'collapsible' }>;
type RenderChild = (id: string) => ReactNode;

/** One child at a time; which one is the reader's choice and stays with this view of the surface. */
function SurfaceTabs({ view, renderChild }: { view: Extract<LayoutView, { type: 'tabs' }>; renderChild: RenderChild }) {
  const { identity } = usePresentationSurface();
  const [choice, setSelected] = useWorkspaceValue(
    identity ? identity + JSON.stringify(view.tabs) : null,
    view.tabs[0]!.child,
  );
  const selected = view.tabs.some((t) => t.child === choice) ? choice : view.tabs[0]!.child;
  return (
    <Tabs
      className="surface-tabs"
      variant={view.style === 'segmented' ? 'segmented' : 'underline'}
      tabs={view.tabs.map((tab) => ({ id: tab.child, label: tab.label }))}
      value={selected}
      onChange={setSelected}
    >
      {renderChild(selected)}
    </Tabs>
  );
}

function SurfaceCollapsible({
  view,
  renderChild,
}: {
  view: Extract<LayoutView, { type: 'collapsible' }>;
  renderChild: RenderChild;
}) {
  const { identity } = usePresentationSurface();
  const [open, setOpen] = useWorkspaceValue(
    identity ? identity + JSON.stringify([view.title, ...view.children]) : null,
    view.open,
  );
  return (
    <Disclosure
      className="surface-collapsible"
      open={open}
      onOpenChange={setOpen}
      summary={<span className="surface-collapsible-title">{view.title}</span>}
      bodyClassName="surface-stack"
    >
      {view.children.map(renderChild)}
    </Disclosure>
  );
}

/** A titled group laid out whole, as a print shows a tab or a collapsible. */
function UnfoldedGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="surface-unfolded">
      <h4 className="surface-group-title">{title}</h4>
      <div className="surface-stack">{children}</div>
    </section>
  );
}

/**
 * A node that lays out others. Rows and grids keep their columns while each stays readable and stack below that; tabs
 * and collapsibles switch on the page and lie open in a print, which cannot be switched.
 */
export function SurfaceLayout({ view, renderChild }: { view: LayoutView; renderChild: RenderChild }) {
  const unfolded = usePresentationSurface().mode === 'print';
  switch (view.type) {
    case 'stack':
      return <div className="surface-stack">{view.children.map(renderChild)}</div>;
    case 'row':
      return (
        <div className="surface-columns">
          <div className={cn('surface-columns-grid', 'is-row', `is-count-${view.children.length}`)}>
            {view.children.map(renderChild)}
          </div>
        </div>
      );
    case 'grid':
      return (
        <div className="surface-columns">
          <div className={cn('surface-columns-grid', `is-cols-${view.columns}`)}>{view.children.map(renderChild)}</div>
        </div>
      );
    case 'card':
      return (
        <section className="surface-card">
          {view.title ? <h4 className="surface-group-title">{view.title}</h4> : null}
          <div className="surface-stack">{view.children.map(renderChild)}</div>
        </section>
      );
    case 'tabs':
      return unfolded ? (
        <div className="surface-stack">
          {view.tabs.map((tab) => (
            <UnfoldedGroup key={tab.child} title={tab.label}>
              {renderChild(tab.child)}
            </UnfoldedGroup>
          ))}
        </div>
      ) : (
        <SurfaceTabs view={view} renderChild={renderChild} />
      );
    case 'collapsible':
      return unfolded ? (
        <UnfoldedGroup title={view.title}>{view.children.map(renderChild)}</UnfoldedGroup>
      ) : (
        <SurfaceCollapsible view={view} renderChild={renderChild} />
      );
  }
}
