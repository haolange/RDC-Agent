const DOCUMENT_EXTENSIONS = new Set(['.md', '.markdown', '.txt']);
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);

export type LocalReferenceKind = 'document' | 'image' | 'other';

const hasScheme = (value: string) => /^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value);

/** Decode the visible label only. The reader still sends the original reference for main to resolve. */
export function displayLocalPath(path: string): string {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

/**
 * What a link to a file on this machine points at: a project document the app reads in place, an image it shows, or
 * another file it does not open. Web, mail and other schemes and in-page anchors are not local references.
 */
export function localReference(href: string): { path: string; kind: LocalReferenceKind } | null {
  const value = href.trim();
  if (!value || value.startsWith('#') || hasScheme(value)) return null;
  const path = value.replace(/[?#].*$/su, '');
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : '';
  const kind = DOCUMENT_EXTENSIONS.has(extension) ? 'document' : IMAGE_EXTENSIONS.has(extension) ? 'image' : 'other';
  return { path, kind };
}

/**
 * A relative reference inside a project document, rewritten from the document's own folder to the project root, which
 * is where the main process resolves it. Absolute paths and scheme references stay as written; a reference that
 * climbs above the project root keeps its `..` so the main process refuses it.
 */
export function referenceFromDocument(reference: string, documentPath: string | null): string {
  const value = reference.trim();
  if (!documentPath || !value || hasScheme(value) || value.startsWith('/') || /^[a-z]:[\\/]/i.test(value)) return value;
  const parts = documentPath
    .split('/')
    .slice(0, -1)
    .map((part) => encodeURI(part));
  for (const part of value.replace(/\\/gu, '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}
