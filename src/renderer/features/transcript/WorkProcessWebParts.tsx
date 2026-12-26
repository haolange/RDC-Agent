import React from 'react';
import { Reveal } from '../../ui/Reveal';
import { useI18n } from '../../i18n';
import { FaviconImage } from '../../patterns/FaviconImage';
import { ActiveSignalText } from '../../ui/ActiveSignalText';
import { Icon } from '../../ui/Icon';
import { WebSourceStrip } from './WebSourceStrip';
import { useScopedWorkDisclosure } from './ScopedWorkDisclosure';
import { WorkCardHeader } from './WorkCardHeader';
import { WorkProcessRailIcon } from './WorkProcessRailIcon';
import { isTrackActivity } from './workProcessTrack';
import { webGroupHeadline } from './workProcessHeadline';
import type { WorkProcessRow, WorkProcessWebPage } from './workProcessTypes';
import type { ToolRowModel } from './workProcessToolTypes';

const pageLabel = (page: WorkProcessWebPage) => page.title?.trim() || page.domain;

export const WebSite: React.FC<{ page: WorkProcessWebPage }> = ({ page }) => {
  const tooltip = [page.failure ?? page.title, page.url].filter(Boolean).join('\n');
  return page.url && page.state !== 'pending' ? (
    <a
      className="work-process-web-site"
      data-tooltip={tooltip}
      href={page.url}
      target="_blank"
      rel="noreferrer noopener"
      onClick={(event) => event.stopPropagation()}
    >
      {page.domain}
    </a>
  ) : (
    <span className="work-process-web-site">{page.domain}</span>
  );
};

export const WebPillStrip: React.FC<{
  pages: readonly WorkProcessWebPage[];
  marksRead?: boolean;
}> = ({ pages, marksRead = false }) => {
  const { t } = useI18n();
  return (
    <WebSourceStrip>
      {pages.map((page, index) => {
        const tooltip =
          page.state === 'failed'
            ? [t('chat.webPageFailed', { page: pageLabel(page) }), page.failure].filter(Boolean).join('\n')
            : [page.title, page.url].filter(Boolean).join('\n') || page.domain;
        const className = `work-process-web-pill is-${page.state}${marksRead && !page.read ? ' is-unread' : ''}`;
        const content = (
          <>
            {page.state === 'failed' ? (
              <Icon name="warning" size={14} className="work-process-web-pill-mark" />
            ) : (
              <FaviconImage domain={page.domain} />
            )}
            {page.domain}
          </>
        );
        return page.url && page.state !== 'pending' ? (
          <a
            aria-label={tooltip}
            draggable={false}
            key={`${page.url}:${index}`}
            className={className}
            href={page.url}
            target="_blank"
            rel="noreferrer noopener"
            data-tooltip={tooltip}
            onClick={(event) => event.stopPropagation()}
          >
            {content}
          </a>
        ) : (
          <span key={`${page.domain}:${index}`} className={className} tabIndex={0} data-tooltip={tooltip}>
            {content}
          </span>
        );
      })}
    </WebSourceStrip>
  );
};

export const WebPageList: React.FC<{ pages: readonly WorkProcessWebPage[] }> = ({ pages }) => {
  return (
    <ul className="work-process-web-list" data-testid="work-process-tool-preview">
      {pages.map((page, index) => (
        <li key={`${page.url ?? page.domain}:${index}`} className={`work-process-web-item is-${page.state}`}>
          <FaviconImage domain={page.domain} />
          <div className="work-process-web-item-copy">
            {page.url ? (
              <a
                className="work-process-web-item-title"
                href={page.url}
                target="_blank"
                rel="noreferrer noopener"
                onClick={(event) => event.stopPropagation()}
              >
                {pageLabel(page)}
              </a>
            ) : (
              <span className="work-process-web-item-title">{pageLabel(page)}</span>
            )}
            <span className="work-process-web-item-url">{page.url ?? page.domain}</span>
            {page.failure ? <p className="work-process-web-item-snippet">{page.failure}</p> : null}
            {page.snippet ? <p className="work-process-web-item-snippet">{page.snippet}</p> : null}
          </div>
        </li>
      ))}
    </ul>
  );
};

/** One disclosure opens the list of sources with their receipts. */
export const ReadGroupRow: React.FC<{
  row: Extract<WorkProcessRow, { type: 'webGroup' | 'artifactGroup' }>;
  renderMember: (member: ToolRowModel) => React.ReactNode;
}> = ({ row, renderMember }) => {
  const { t } = useI18n();
  const [expanded, toggle] = useScopedWorkDisclosure(`read-group-${row.id}`, false);
  const web = row.type === 'webGroup';
  const headline = web
    ? webGroupHeadline(row, t)
    : t('chat.workProcessArtifactReads', {
        count: row.members.length,
        object: row.members[0].target || row.members[0].category,
      });
  return (
    <li
      className={`work-process-step is-appear status-${row.status} ${web ? 'kind-web family-web' : 'kind-tool family-generic'}`}
      data-testid={web ? 'work-process-web-group' : 'work-process-artifact-group'}
    >
      <WorkProcessRailIcon row={row} />
      <div className="work-process-step-content">
        <div
          className={`work-process-tool-card status-${row.status}${expanded ? ' is-expanded' : ''} is-expandable`}
          data-testid="work-process-tool-card"
          data-family={web ? 'web' : 'generic'}
          data-locate
        >
          <WorkCardHeader
            onClick={(event) => {
              event.preventDefault();
              toggle();
            }}
            expanded={expanded}
            title={headline}
            duration={web ? undefined : row.duration}
            icon={
              <Icon
                name={web ? 'web-fetch' : row.members[0].icon}
                className="work-process-icon work-process-tool-card-icon"
              />
            }
            titleContent={
              <ActiveSignalText active={isTrackActivity(row)} tone="info">
                {headline}
              </ActiveSignalText>
            }
          />
          {web && (
            <div className="work-process-tool-card-body family-web">
              <WebPillStrip pages={row.pages} />
            </div>
          )}
          <Reveal open={expanded}>
            <div className="work-process-tool-card-expand">
              <ol className="work-process-steps work-process-read-members">{row.members.map(renderMember)}</ol>
            </div>
          </Reveal>
        </div>
      </div>
    </li>
  );
};
