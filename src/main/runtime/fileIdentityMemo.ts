import fs from 'fs';
import { statToken } from './fileIdentity';

/**
 * What the file at this path is now, without following a link: a write, a replacement or a link swapped in changes it.
 */
export function pathIdentity(filePath: string): string {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  return stat ? statToken(stat) : 'missing';
}

/** `pathIdentity`, asked without blocking the event loop. */
export async function readPathIdentity(filePath: string): Promise<string> {
  try {
    return statToken(await fs.promises.lstat(filePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

/** One checked file: what it was before it was read, and what the check found. */
export interface CheckedFile<T> {
  filePath: string;
  identity: string;
  value: T;
}

/** Beyond this many remembered files the memo starts over; a lookup that misses simply checks again. */
const MAX_REMEMBERED_FILES = 4096;

/**
 * A check of one file's content, kept while the file keeps its identity. A changed, replaced or removed file is
 * checked again; a check that throws is not kept.
 */
export class FileIdentityMemo<T> {
  private readonly entries = new Map<string, CheckedFile<T>>();

  get(key: string, check: () => CheckedFile<T>): T {
    const known = this.entries.get(key);
    if (known && pathIdentity(known.filePath) === known.identity) return known.value;
    const checked = check();
    this.remember(key, checked);
    return checked.value;
  }

  /**
   * Checks the file off the event loop when nothing valid is remembered, so a later `get` answers from memory. True
   * when what is remembered changed; a check that fails is left for `get` to repeat and throw.
   */
  async warm(key: string, check: () => Promise<CheckedFile<T>>): Promise<boolean> {
    const known = this.entries.get(key);
    if (known && (await readPathIdentity(known.filePath)) === known.identity) return false;
    this.entries.delete(key);
    try {
      this.remember(key, await check());
      return true;
    } catch {
      return known !== undefined;
    }
  }

  private remember(key: string, entry: CheckedFile<T>): void {
    if (this.entries.size >= MAX_REMEMBERED_FILES) this.entries.clear();
    this.entries.set(key, entry);
  }
}
