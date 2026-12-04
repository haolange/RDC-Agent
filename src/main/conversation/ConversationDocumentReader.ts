import fs from 'fs';
import path from 'path';
import { AppError } from '@shared/errors/appError';
import { containedRealpath } from './containedRealpath';

const DOCUMENT_EXTENSIONS = new Set(['.md', '.markdown', '.txt']);
const DOCUMENT_MAX_BYTES = 2 * 1024 * 1024;

export interface ProjectDocument {
  /** Where the document sits in the project, with forward slashes, after symlinks are followed. */
  path: string;
  text: string;
}

/** The project-relative form of a reference an answer links to, or a refusal for anything that is not a plain path. */
function projectReference(reference: string): string {
  if (reference.includes('\0')) throw new AppError('DOCUMENT_SCOPE_DENIED', 'the path contains a NUL character.');
  if (/^[a-z][a-z0-9+.-]*:/i.test(reference) && !/^[a-z]:[\\/]/i.test(reference)) {
    throw new AppError('DOCUMENT_SCOPE_DENIED', 'only paths inside the project can be read.');
  }
  try {
    return decodeURI(reference);
  } catch {
    throw new AppError('DOCUMENT_NOT_FOUND', 'the path is not a valid URI path.');
  }
}

/**
 * A Markdown or plain-text file of the session's project, for reading in the app. Relative references resolve from
 * the project root; nothing outside the project resolves, symlinks included, and only UTF-8 text is returned.
 */
export function readProjectDocument(reference: string, projectRoot: string | null): ProjectDocument {
  if (!projectRoot) throw new AppError('DOCUMENT_SCOPE_DENIED', 'the session has no project.');
  const located = containedRealpath(path.resolve(projectRoot, projectReference(reference)), projectRoot);
  if ('refused' in located) {
    throw located.refused === 'missing'
      ? new AppError('DOCUMENT_NOT_FOUND', reference)
      : new AppError('DOCUMENT_SCOPE_DENIED', 'the file is outside the project.');
  }
  if (!DOCUMENT_EXTENSIONS.has(path.extname(located.path).toLowerCase())) {
    throw new AppError('DOCUMENT_TYPE_DENIED', 'only .md, .markdown and .txt files open in the reader.');
  }
  const stat = fs.statSync(located.path);
  if (!stat.isFile()) throw new AppError('DOCUMENT_NOT_FOUND', reference);
  if (stat.size > DOCUMENT_MAX_BYTES) throw new AppError('DOCUMENT_TOO_LARGE', `${stat.size} bytes.`);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(located.path));
  } catch {
    throw new AppError('DOCUMENT_TYPE_DENIED', 'the file is not UTF-8 text.');
  }
  return { path: path.relative(located.root, located.path).split(path.sep).join('/'), text };
}
