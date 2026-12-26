import { useState } from 'react';
import { formatTokenCount } from '@shared/utils/tokens';
import { Reveal } from '../../ui/Reveal';
import { useElectronApi } from '../../hooks/useElectronApi';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/cn';
import { errorDetail } from '../../lib/errorDetail';
import { readContextNodeText } from '../../services/contextComposition';
import { Button } from '../../ui/Button';
import { Chevron } from '../../ui/Chevron';
import { Icon } from '../../ui/Icon';
import { InlineError } from '../../ui/InlineError';
import { PlainButton } from '../../ui/PlainButton';
import { CATEGORY_ICONS } from './contextCategories';
import { contextNodeLabel, contextNodeNote, keepsToolNames } from './contextNodeLabel';
import { useContextAgentName, useToolLabel } from './contextPanelHost';
import type { IconName } from '../../ui/Icon';
import type { ContextComposition, ContextNode, ContextRequestRef } from '@shared/types/contextComposition';
import type { ContextCategoryId } from '@shared/types/session';
import './contextCategories.css';
import './ContextExplorer.css';

/** What a conversation item is, at a glance; other rows are told apart by name alone. */
const ITEM_ICONS: Partial<Record<ContextNode['kind'], IconName>> = {
  turn: 'background-message',
  'user-message': 'user',
  'assistant-text': 'spark',
  thinking: 'brain',
  'tool-call': 'tool',
  'tool-result': 'output',
  image: 'image',
  summary: 'layers',
  'request-tail': 'monitor',
};

interface ExplorerContext {
  sessionId: string;
  request: ContextRequestRef;
  /** The Agents the request's `subagent` tool could delegate to. */
  delegates: readonly string[];
  expanded: ReadonlySet<string>;
  onToggle: (id: string) => void;
  activeCategory: ContextCategoryId | null;
  onActiveCategory: (id: ContextCategoryId | null) => void;
}

/** A row's full text, read page by page on request; the preview stands until the person asks for the rest. */
function FullText({ node, context }: { node: ContextNode; context: ExplorerContext }) {
  const { t } = useI18n();
  const api = useElectronApi();
  const [text, setText] = useState<{ value: string; total: number } | null>(null);
  const [reading, setReading] = useState(false);
  const [failure, setFailure] = useState<string>();
  const read = async () => {
    setReading(true);
    setFailure(undefined);
    try {
      const page = await readContextNodeText(api, {
        sessionId: context.sessionId,
        request: context.request,
        nodeId: node.id,
        offset: text?.value.length ?? 0,
      });
      if (!page) throw new Error(`The request no longer holds ${node.id}`);
      setText((current) => ({ value: (current?.value ?? '') + page.text, total: page.total }));
    } catch (error) {
      setFailure(errorDetail(error));
    } finally {
      setReading(false);
    }
  };
  const more = text ? text.value.length < text.total : node.hasMore === true;
  return (
    <div className="context-explorer-text">
      <pre className="context-explorer-preview">{text?.value ?? node.preview}</pre>
      {more ? (
        <Button
          size="sm"
          variant="ghost"
          className="context-explorer-more"
          loading={reading}
          onClick={() => void read()}
        >
          {t(text ? 'contextComposition.readMore' : 'contextComposition.showFull')}
        </Button>
      ) : null}
      {failure !== undefined ? <InlineError detail={failure}>{t('contextComposition.textFailed')}</InlineError> : null}
    </div>
  );
}

function RowCount({ node }: { node: ContextNode }) {
  const count =
    node.kind === 'category' && node.category === 'conversation'
      ? node.children?.reduce((sum, child) => sum + (child.kind === 'turn' ? (child.children?.length ?? 0) : 1), 0)
      : node.count;
  return count ? <span className="context-explorer-count">{count}</span> : null;
}

/** What an opened row shows: its items or the requested text. */
function RowBody({ node, context, labelTools }: { node: ContextNode; context: ExplorerContext; labelTools: boolean }) {
  const { t } = useI18n();

  return (
    <>
      {node.kind === 'category' && node.category === 'subagents' && context.delegates.length > 0 ? (
        <p className="context-explorer-about">
          {t('contextComposition.about.subagentsWith', { agents: context.delegates.join(t('chat.listSeparator')) })}
        </p>
      ) : null}
      {node.kind === 'category' && node.category === 'deferred_tools' ? (
        <p className="context-explorer-about">{t('contextComposition.about.deferred_tools')}</p>
      ) : null}
      {node.preview ? <FullText node={node} context={context} /> : null}
      {node.children?.length ? (
        <ul className="context-explorer-children">
          {node.children.map((child) => (
            <ExplorerRow
              key={child.id}
              node={child}
              context={context}
              labelTools={labelTools && !keepsToolNames(node)}
            />
          ))}
        </ul>
      ) : null}
    </>
  );
}

function ExplorerRow({
  node,
  context,
  labelTools,
}: {
  node: ContextNode;
  context: ExplorerContext;
  labelTools: boolean;
}) {
  const { t } = useI18n();
  const toolLabel = useToolLabel();
  const isCategory = node.kind === 'category';
  const openable =
    Boolean(node.children?.length) ||
    Boolean(node.preview) ||
    (isCategory &&
      (node.category === 'deferred_tools' || (node.category === 'subagents' && context.delegates.length > 0)));
  const open = openable && context.expanded.has(node.id);
  const icon = isCategory ? CATEGORY_ICONS[node.category] : ITEM_ICONS[node.kind];
  const note = contextNodeNote(node, t);
  const chevron = openable ? <Chevron open={open} size={12} /> : null;
  const cells = (
    <>
      <span className="context-explorer-chevron" aria-hidden="true">
        {chevron}
      </span>
      {icon ? <Icon name={icon} size={14} className="context-explorer-icon" /> : null}
      <span className="context-explorer-name">
        <span className="context-explorer-label">{contextNodeLabel(node, t, toolLabel, labelTools)}</span>
        <RowCount node={node} />
        {note ? <span className="context-explorer-note">{note}</span> : null}
      </span>
      <span className="context-explorer-tokens">
        {node.category === 'deferred_tools' ? '~' : ''}
        {formatTokenCount(node.tokens)}
      </span>
    </>
  );
  const className = cn(
    'context-explorer-row',
    isCategory && 'is-category',
    isCategory && context.activeCategory === node.category && 'is-active',
  );
  return (
    <li
      className={cn('context-explorer-item', isCategory && node.category === 'deferred_tools' && 'is-separated')}
      data-node-id={node.id}
      onPointerEnter={isCategory ? () => context.onActiveCategory(node.category) : undefined}
    >
      {openable ? (
        <PlainButton
          className={className}
          data-segment={isCategory ? node.category : undefined}
          aria-expanded={open}
          onClick={() => context.onToggle(node.id)}
        >
          {cells}
        </PlainButton>
      ) : (
        <div className={className}>{cells}</div>
      )}
      <Reveal open={open}>
        <div className="context-explorer-body">
          <RowBody node={node} context={context} labelTools={labelTools} />
        </div>
      </Reveal>
    </li>
  );
}

/**
 * What one request carried, as a tree: each category a quiet row with its share, opening onto its items.
 * Items open onto their text. Names are the ones a person knows: tools as the transcript names them, skills,
 * instruction files, MCP servers; the full text of an item is read only when asked for.
 */
export function ContextExplorer({
  composition,
  sessionId,
  expanded,
  onToggle,
  activeCategory,
  onActiveCategory,
}: {
  composition: ContextComposition;
  sessionId: string;
  expanded: ReadonlySet<string>;
  onToggle: (id: string) => void;
  activeCategory: ContextCategoryId | null;
  onActiveCategory: (id: ContextCategoryId | null) => void;
}) {
  const agentName = useContextAgentName();
  const context: ExplorerContext = {
    sessionId,
    request: composition.request,
    delegates: composition.delegates.flatMap((id) => {
      const name = agentName(id);
      return name ? [name] : [];
    }),
    expanded,
    onToggle,
    activeCategory,
    onActiveCategory,
  };
  return (
    <ul className="context-explorer" onPointerLeave={() => onActiveCategory(null)}>
      {composition.categories.map((node) => (
        <ExplorerRow key={node.id} node={node} context={context} labelTools />
      ))}
    </ul>
  );
}
