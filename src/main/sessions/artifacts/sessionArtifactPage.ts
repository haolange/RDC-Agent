import { sliceUtf8Bytes } from '../../runtime/toolFiles';
import {
  ARTIFACT_READ_MAX_OUTPUT_BYTES,
  ARTIFACT_READ_MAX_OUTPUT_LINES,
  SessionArtifactError,
} from './sessionArtifactContract';
import {
  readArtifactJsonView,
  searchedMultilineFields,
  type ArtifactJsonTextView,
  type ArtifactMultilineField,
} from './SessionArtifactJsonInspection';
import { selectArtifactSearch, type ArtifactSearchGroup, type ArtifactTextSearch } from './SessionArtifactTextSearch';
import type { SessionArtifactLoad } from './SessionArtifactResolver';
import type { SessionArtifactCategory, SessionArtifactSourceRef } from './sessionArtifactContract';

export interface SessionArtifactPageOptions {
  offset?: number;
  column?: number;
  limit?: number;
  maxBytes?: number;
  includeImageData?: boolean;
  /** Show a JSON artifact as a reader sees it: chunks joined and embedded JSON decoded (readArtifactJsonView). */
  decodeJson?: boolean;
  /** Start the JSON view at this RFC 6901 pointer. */
  textPointer?: string;
  /** One literal pages by cursor; several return their groups of matches without a cursor. */
  search?: string | readonly string[];
  /** Lines of context around each searched match. */
  contextLines?: number;
}

export interface SessionArtifactPage {
  textView?: ArtifactJsonTextView;
  search?: ArtifactTextSearch;
  /** Set instead of `search` when several literals were searched: the matches of each. */
  searchGroups?: ArtifactSearchGroup[];
  /** Multi-line strings of a JSON view that hold a searched literal, which the view shows as one escaped line. */
  multilineFields?: ArtifactMultilineField[];
  /** Opt-in native vision payload; absent from ordinary IPC reads. */
  imageData?: string;
  uri: string;
  category: SessionArtifactCategory;
  relativePath: string;
  mimeType: string;
  hash: string;
  bytes: number;
  text?: string;
  truncated: boolean;
  offset: number;
  limit: number;
  totalLines?: number;
  next?: { offset: number; column: number };
  owner?: string;
  source?: SessionArtifactSourceRef;
}

/** One bounded page, search or JSON view of an artifact already loaded and checked; it reads no file. */
export function artifactPage(
  artifact: SessionArtifactLoad,
  options: SessionArtifactPageOptions = {},
): SessionArtifactPage {
  const { bytes, fileMimeType, mimeType } = artifact;
  const isImage = mimeType.startsWith('image/');
  const selectsText = options.textPointer !== undefined;
  if (selectsText && fileMimeType !== 'application/json') {
    throw new SessionArtifactError(
      'ARTIFACT_MIME_DENIED',
      'textPointer selects inside a JSON artifact. Omit it for images or plain text.',
    );
  }
  if ((options.search !== undefined || selectsText) && isImage) {
    throw new SessionArtifactError('ARTIFACT_MIME_DENIED', 'Text selection and search do not read image pixels.');
  }
  const offset = Math.max(1, Math.floor(options.offset ?? 1));
  const limit = Math.max(
    1,
    Math.min(ARTIFACT_READ_MAX_OUTPUT_LINES, Math.floor(options.limit ?? ARTIFACT_READ_MAX_OUTPUT_LINES)),
  );
  const described = {
    uri: artifact.uri,
    category: artifact.category,
    relativePath: artifact.relativePath,
    mimeType,
    hash: artifact.hash,
    bytes: artifact.size,
    limit,
    owner: artifact.owner,
    source: artifact.source,
  };
  if (isImage) {
    return {
      ...described,
      ...(options.includeImageData ? { imageData: bytes.toString('base64') } : {}),
      truncated: false,
      offset: 1,
    };
  }
  const view =
    (options.decodeJson || selectsText) && fileMimeType === 'application/json'
      ? readArtifactJsonView(bytes, options.textPointer)
      : undefined;
  const text = view?.text ?? bytes.toString('utf8').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const shown = { ...described, offset, totalLines: lines.length, ...(view ? { textView: view.view } : {}) };
  const column = Math.max(0, Math.floor(options.column ?? 0));
  const firstLine = lines[offset - 1] ?? '';
  if (column > firstLine.length || (column > 0 && /[\uDC00-\uDFFF]/.test(firstLine[column] ?? ''))) {
    throw new SessionArtifactError('ARTIFACT_URI_INVALID', 'Invalid paging column; use the exact returned cursor.');
  }
  const maxBytes = Math.max(4, Math.min(ARTIFACT_READ_MAX_OUTPUT_BYTES, options.maxBytes ?? Infinity));
  if (options.search !== undefined) {
    const found = selectArtifactSearch(text, options.search, options, {
      cursor: { offset, column },
      limit,
      maxBytes,
    });
    return {
      ...shown,
      ...found,
      ...searchedMultilineFields(view, options.search),
      truncated: found.next !== undefined,
    };
  }
  const window = lines.slice(offset - 1, offset - 1 + limit);
  if (window.length) window[0] = window[0]!.slice(column);
  const hasLaterLines = offset - 1 + window.length < lines.length;
  const selected = window.join('\n') + (hasLaterLines ? '\n' : '');
  const rendered = sliceUtf8Bytes(selected, maxBytes);
  const truncated = hasLaterLines || rendered.length < selected.length;
  const consumed = rendered.split('\n');
  const lastLine = consumed[consumed.length - 1]!;
  return {
    ...shown,
    text: rendered,
    truncated,
    ...(truncated
      ? {
          next: {
            offset: offset + consumed.length - 1,
            column: consumed.length === 1 ? column + rendered.length : lastLine.length,
          },
        }
      : {}),
  };
}
