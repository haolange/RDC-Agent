import fs from 'fs';
import { statToken } from './fileIdentity';

/**
 * What the file at this path is now, without following a link: a write, a replacement or a link swapped in changes it.
 */
export function pathIdentity(filePath: string): string {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  return stat ? statToken(stat) : 'missing';
}

/** Beyond this many remembered files the memo starts over; a lookup that misses simply checks again. */
const MAX_REMEMBERED_FILES = 4096;

/**
 * A check of one file's content, kept while the file keeps its identity. A changed, replaced or removed file is
 * checked again; a check that throws is not kept.
 */
export class FileIdentityMemo<T> {
  private readonly entries = new Map<string, { filePath: string; identity: string; value: T }>();

  get(key: string, check: () => { filePath: string; value: T }): T {
    const known = this.entries.get(key);
    if (known && pathIdentity(known.filePath) === known.identity) return known.value;
    const { filePath, value } = check();
    if (this.entries.size >= MAX_REMEMBERED_FILES) this.entries.clear();
    this.entries.set(key, { filePath, identity: pathIdentity(filePath), value });
    return value;
  }
}
