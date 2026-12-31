import React from 'react';
import { useI18n } from '../../i18n';
import { copyAppText } from '../../hooks/appShellBridge';
import { CopyButton } from '../../ui/CopyButton';
import { WorkProcessHighlightedCode } from './WorkProcessHighlightedCode';
import { WorkProcessImageThumbs } from './WorkProcessImageThumbs';
import type { ToolRowModel } from './workProcessToolTypes';

export const isDedicatedFamily = (family: ToolRowModel['family']): boolean =>
  family === 'interpreter' || family === 'memory' || family === 'skill' || family === 'mcp' || family === 'runtime';

export const CopyPathButton: React.FC<{ path: string }> = ({ path }) => {
  const { t } = useI18n();
  const copy = async () => {
    if (!path) return false;
    await copyAppText(path);
    return true;
  };
  return (
    <CopyButton
      className="work-process-tool-card-copy"
      onCopy={copy}
      label={t('chat.workProcessCopy')}
      copiedLabel={t('chat.workProcessCopied')}
    />
  );
};

const ChipRow: React.FC<{ chips?: string[] }> = ({ chips }) => {
  if (!chips?.length) return null;
  return (
    <div className="work-process-tool-chips">
      {chips.map((chip) => (
        <span key={chip} className="work-process-path-chip">
          {chip}
        </span>
      ))}
    </div>
  );
};

export const PathRow: React.FC<{ path: string }> = ({ path }) => (
  <div className="work-process-family-path">
    <code className="work-process-tool-card-path" tabIndex={0} data-tooltip={path}>
      {path}
    </code>
    <CopyPathButton path={path} />
  </div>
);

/** tool_script runs JavaScript; code_interpreter runs Python. */
const codeLanguage = (row: ToolRowModel) => (row.toolName === 'tool_script' ? 'javascript' : 'python');

const InterpreterBody: React.FC<{ row: ToolRowModel }> = ({ row }) => {
  const code = row.commandText?.trim() || row.bodyText?.trim() || '';
  if (!code && !row.imagePreviews?.length) return null;
  return (
    <div className="work-process-tool-card-body family-interpreter">
      {code ? <WorkProcessHighlightedCode code={code} language={codeLanguage(row)} collapsed /> : null}
      {row.imagePreviews?.length ? <WorkProcessImageThumbs previews={row.imagePreviews} /> : null}
    </div>
  );
};

const InterpreterDetail: React.FC<{ row: ToolRowModel }> = ({ row }) => {
  const { t } = useI18n();
  const code = row.commandText?.trim() || '';
  const stdout = row.previewLines.join('\n').trim();
  if (!code && !stdout) return null;
  return (
    <div className="work-process-tool-card-detail family-interpreter" data-testid="work-process-tool-preview">
      {code ? <WorkProcessHighlightedCode code={code} language={codeLanguage(row)} /> : null}
      {stdout ? (
        <div className="work-process-family-stdout">
          <span className="work-process-tool-detail-heading">{t('chat.workProcessInterpreterStdout')}</span>
          <pre className="work-process-shell-stdout">{stdout}</pre>
        </div>
      ) : null}
    </div>
  );
};

const MemoryBody: React.FC<{ row: ToolRowModel }> = ({ row }) => {
  if (!row.chips?.length) return null;
  return (
    <div className="work-process-tool-card-body family-memory">
      <ChipRow chips={row.chips} />
    </div>
  );
};

const MemoryDetail: React.FC<{ row: ToolRowModel }> = ({ row }) => {
  if (row.previewLines.length === 0) return null;
  return (
    <div className="work-process-tool-card-detail family-memory" data-testid="work-process-tool-preview">
      <ul className="work-process-tool-card-list">
        {row.previewLines.map((line) => (
          <li key={line} className="work-process-tool-card-list-item">
            {line}
          </li>
        ))}
      </ul>
    </div>
  );
};

const SkillDetail: React.FC<{ row: ToolRowModel }> = ({ row }) => {
  const description = row.previewLines[0] || row.bodyText?.trim() || '';
  const path = row.pathChip?.trim() || '';
  if (!description && !path) return null;
  return (
    <div className="work-process-tool-card-detail family-skill" data-testid="work-process-tool-preview">
      {description ? <p className="work-process-tool-card-caption">{description}</p> : null}
      {path ? <PathRow path={path} /> : null}
    </div>
  );
};

const McpBody: React.FC<{ row: ToolRowModel }> = ({ row }) => {
  if (!row.chips?.length) return null;
  return (
    <div className="work-process-tool-card-body family-mcp">
      <ChipRow chips={row.chips} />
    </div>
  );
};

const McpDetail: React.FC<{ row: ToolRowModel }> = ({ row }) => {
  if (row.previewLines.length === 0) return null;
  return (
    <div className="work-process-tool-card-detail family-mcp" data-testid="work-process-tool-preview">
      <pre className="work-process-tool-card-preview">{row.previewLines.join('\n')}</pre>
    </div>
  );
};

const RuntimeBody: React.FC<{ row: ToolRowModel }> = ({ row }) => {
  const path = row.pathChip?.trim() || '';
  if (path) {
    return (
      <div className="work-process-tool-card-body family-runtime">
        <PathRow path={path} />
      </div>
    );
  }
  if (!row.chips?.length) return null;
  return (
    <div className="work-process-tool-card-body family-runtime">
      <ChipRow chips={row.chips} />
    </div>
  );
};

const RuntimeDetail: React.FC<{ row: ToolRowModel }> = ({ row }) => {
  if (row.previewLines.length === 0 && !row.pathChip) return null;
  if (row.toolName === 'tool_search') {
    return (
      <div className="work-process-tool-card-detail family-runtime" data-testid="work-process-tool-preview">
        <ul className="work-process-tool-card-list">
          {row.previewLines.map((line) => (
            <li key={line} className="work-process-tool-card-list-item">
              {line}
            </li>
          ))}
        </ul>
      </div>
    );
  }
  return (
    <div className="work-process-tool-card-detail family-runtime" data-testid="work-process-tool-preview">
      {row.pathChip ? <PathRow path={row.pathChip} /> : null}
      {row.previewLines.length > 0 ? (
        <pre className="work-process-tool-card-preview">{row.previewLines.join('\n')}</pre>
      ) : null}
    </div>
  );
};

/**
 * The words a dedicated family shows on its own line, after the title: the memory it found, the skill it loaded, what
 * an MCP tool or a runtime step answered. Code, paths and chips stay below as content.
 */
export function familyInlineSummary(row: ToolRowModel): string {
  if (row.family === 'memory') return row.bodyText?.trim() || row.previewLines[0] || '';
  if (row.family === 'skill') return row.chips?.join(' · ') || row.target;
  if (row.family === 'mcp') return row.bodyText?.trim() || row.previewLines[0] || '';
  if (row.toolName === 'gpu') return row.target;
  if (row.family === 'runtime') return row.pathChip?.trim() ? '' : row.bodyText?.trim() || '';
  return '';
}

export const FamilyLayerBody: React.FC<{ row: ToolRowModel }> = ({ row }) => {
  if (row.family === 'interpreter') return <InterpreterBody row={row} />;
  if (row.family === 'memory') return <MemoryBody row={row} />;
  if (row.family === 'mcp') return <McpBody row={row} />;
  if (row.family === 'runtime') return <RuntimeBody row={row} />;
  return null;
};

export const FamilyLayerDetail: React.FC<{ row: ToolRowModel }> = ({ row }) => {
  if (row.family === 'interpreter') return <InterpreterDetail row={row} />;
  if (row.family === 'memory') return <MemoryDetail row={row} />;
  if (row.family === 'skill') return <SkillDetail row={row} />;
  if (row.family === 'mcp') return <McpDetail row={row} />;
  if (row.family === 'runtime') return <RuntimeDetail row={row} />;
  return null;
};
