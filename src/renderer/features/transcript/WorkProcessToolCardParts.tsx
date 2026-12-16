import React from 'react';
import { WebPageList, WebPillStrip } from './WorkProcessWebParts';
import { WorkProcessImageThumbs } from './WorkProcessImageThumbs';
import { ToolOutcomeSummary } from './ToolOutcomeSummary';
import {
  CopyPathButton,
  FamilyLayerBody,
  FamilyLayerDetail,
  familyInlineSummary,
  isDedicatedFamily,
} from './WorkProcessFamilyLayers';
import type { ToolRowModel } from './workProcessToolTypes';

export type { ToolRowModel } from './workProcessToolTypes';

/** What a generic or search row's result says, in one line. The title already names a search's pattern. */
const resolveResultText = (row: ToolRowModel): string => {
  if (row.bodyText?.trim()) return row.bodyText.trim();
  if (row.status === 'error' || row.family === 'search') return '';
  if (row.toolName === 'artifact_read') return row.pathChip?.trim() || '';
  return row.pathChip?.trim() || row.target || row.previewLines[0] || '';
};

/**
 * The lines a row lists when opened: its preview, then any sample its presenter chose that the preview lacks. A line
 * that only repeats the summary already on the step's line is shown once, on the line.
 */
export const detailLinesOf = (row: ToolRowModel): string[] => {
  const summary = row.bodyText?.trim();
  const lines = [...row.previewLines, ...(row.bodyLines ?? [])].filter((line) => line !== summary);
  return [...new Set(lines)];
};

export interface InlineSummary {
  text: string;
  /** A command or code reads in the monospace face. */
  code: boolean;
}

/**
 * The second half of a step's one line, after its title (Codex, Claude): the command a shell step ran, or the result
 * a search, listing or lookup came back with ("4 个文件", "1 处匹配 · 1 个文件"). Lists, output and paths wait in the
 * opened step; content that is itself the point (code, images, web pages, outcomes) stays below the line.
 */
export function inlineSummaryOf(row: ToolRowModel): InlineSummary | null {
  if (row.outcome || (row.toolName === 'plan_artifact' && row.status !== 'error')) return null;
  if (row.family === 'shell' || row.family === 'git') {
    const command = row.commandText?.trim() || row.target.trim() || (row.family === 'git' ? row.previewLines[0] : '');
    return command ? { text: command, code: true } : null;
  }
  if (row.family === 'web' || row.family === 'file' || row.family === 'interpreter') return null;
  if (isDedicatedFamily(row.family)) {
    const text = familyInlineSummary(row);
    return text ? { text, code: false } : null;
  }
  const text = resolveResultText(row);
  return text ? { text, code: false } : null;
}

/** Past this length the line may clip, so the opened step repeats the words whole. */
const INLINE_FULL_TEXT_AFTER = 40;

export const inlineNeedsFullText = (summary: InlineSummary | null): boolean =>
  Boolean(summary && !summary.code && summary.text.length > INLINE_FULL_TEXT_AFTER);

export const CardInlineSummary: React.FC<{ summary: InlineSummary | null }> = ({ summary }) =>
  summary ? <span className={`work-card-inline${summary.code ? ' is-code' : ''}`}>{summary.text}</span> : null;

/** What stays under a step's line: content that is the point of the step, never a restatement of the line. */
export const CardBody: React.FC<{ row: ToolRowModel }> = ({ row }) => {
  if (row.toolName === 'plan_artifact' && row.status !== 'error') return null;
  if (row.outcome) return <ToolOutcomeSummary outcome={row.outcome} scopeKey={row.id} />;
  if (isDedicatedFamily(row.family)) return <FamilyLayerBody row={row} />;

  if (row.family === 'web') {
    // A search lists its results; a read shows the site it opened (the title already names the page). One line of pills.
    if (!row.webPages?.length) return null;
    const isSearch = row.toolName === 'web_search';
    return (
      <div className={`work-process-tool-card-body family-web${isSearch ? ' is-search' : ' is-read'}`}>
        <WebPillStrip pages={row.webPages} marksRead={isSearch} showDomains={!isSearch} />
      </div>
    );
  }

  const chips = row.family === 'generic' ? (row.chips ?? []) : [];
  if (chips.length === 0 && !row.imagePreviews?.length) return null;
  return (
    <div className={`work-process-tool-card-body family-${row.family}`}>
      {chips.length > 0 ? (
        <div className="work-process-tool-chips">
          {chips.map((chip) => (
            <span key={chip} className="work-process-path-chip">
              {chip}
            </span>
          ))}
        </div>
      ) : null}
      {row.imagePreviews?.length ? <WorkProcessImageThumbs previews={row.imagePreviews} /> : null}
    </div>
  );
};

/** `path:line: text` from a code search reads as where it is above what it says; any other line stays as written. */
const SEARCH_MATCH = /^(.+?:\d+):\s?(.*)$/;

const SearchLine: React.FC<{ line: string }> = ({ line }) => {
  const match = SEARCH_MATCH.exec(line);
  if (!match || !match[2]) return <>{line}</>;
  return (
    <span className="work-process-match">
      <span className="work-process-match-location">{match[1]}</span>
      <span className="work-process-match-text">{match[2]}</span>
    </span>
  );
};

export const FamilyDetail: React.FC<{ row: ToolRowModel }> = ({ row }) => {
  if (isDedicatedFamily(row.family)) return <FamilyLayerDetail row={row} />;

  const lines = row.family === 'search' || row.family === 'generic' ? detailLinesOf(row) : row.previewLines;
  if (row.family === 'shell' || row.family === 'git') {
    const command = row.commandText?.trim() || row.target.trim();
    if (!command && lines.length === 0) return null;
    return (
      <div className="work-process-tool-card-detail family-shell" data-testid="work-process-tool-preview">
        {command ? <pre className="work-process-shell-command">{`$ ${command}`}</pre> : null}
        {lines.length > 0 ? <pre className="work-process-shell-stdout">{lines.join('\n')}</pre> : null}
      </div>
    );
  }

  if (row.family === 'file') {
    const path = row.pathChip?.trim() || row.target;
    if (lines.length === 0 && !path) return null;
    return (
      <div className="work-process-tool-card-detail family-file" data-testid="work-process-tool-preview">
        {path ? (
          <div className="work-process-tool-card-path-row">
            <code className="work-process-tool-card-path">{path}</code>
            <CopyPathButton path={path} />
          </div>
        ) : null}
        {row.bodyText ? <p className="work-process-tool-card-caption">{row.bodyText}</p> : null}
        {lines.length > 0 ? <pre className="work-process-tool-card-preview">{lines.join('\n')}</pre> : null}
      </div>
    );
  }

  if (row.family === 'search') {
    if (lines.length === 0) return null;
    return (
      <div className="work-process-tool-card-detail family-search" data-testid="work-process-tool-preview">
        <ul className="work-process-tool-card-list">
          {lines.map((line) => (
            <li key={line} className="work-process-tool-card-list-item">
              <SearchLine line={line} />
            </li>
          ))}
        </ul>
      </div>
    );
  }

  if (row.family === 'web') {
    if (!row.webPages?.length) return null;
    return (
      <div className="work-process-tool-card-detail family-web">
        <WebPageList pages={row.webPages} meta={row.webMeta} />
      </div>
    );
  }

  if (lines.length === 0 && !row.pathChip) return null;
  return (
    <div className="work-process-tool-card-detail family-generic" data-testid="work-process-tool-preview">
      {lines[0] ? <p className="work-process-tool-card-caption">{lines[0]}</p> : null}
      {row.pathChip ? (
        <span className="work-process-path-chip" tabIndex={0} data-tooltip={row.pathChip}>
          {row.pathChip}
        </span>
      ) : null}
      {lines.length > 1 ? <pre className="work-process-tool-card-preview">{lines.slice(1).join('\n')}</pre> : null}
    </div>
  );
};

export const ToolApprovalCallout: React.FC<{ approval: NonNullable<ToolRowModel['approval']> }> = ({ approval }) => {
  return (
    <div className={`work-process-tool-approval status-${approval.status}`} data-testid="work-process-tool-approval">
      <div className="work-process-tool-approval-head">
        <span className="work-process-tool-approval-verb">{approval.verb}</span>
        {approval.metaLines.length > 0 ? (
          <span className="work-process-tool-approval-meta">
            {approval.metaLines.map((line) => (
              <span key={line}>{line}</span>
            ))}
          </span>
        ) : null}
      </div>
      {approval.message ? <p className="work-process-tool-approval-message">{approval.message}</p> : null}
    </div>
  );
};
