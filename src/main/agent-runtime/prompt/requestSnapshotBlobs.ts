import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { StoredFileError } from '../../runtime/atomicFile';
import { schemaValidationError } from '../../runtime/storedDocument';
import type { ZodType } from 'zod';
import type { SnapshotPart } from './requestSnapshotParts';

/** The directory of a request scope that holds its parts; it sits beside the turn directories and is not one. */
export const BLOBS_DIRECTORY = '.blobs';

const blobPath = (scopePath: string, hash: string): string => path.join(scopePath, BLOBS_DIRECTORY, `${hash}.json`);

/**
 * The parts of a scope's requests, one file per part named by the sha256 of its content. A part is written once:
 * plainly, without a temp file and rename, because its name says what it must hold. A write torn by a crash leaves a
 * shorter file, which the next request carrying the part writes again; a read checks the content against the name.
 */
export class RequestSnapshotBlobs {
  /** Parts this process wrote or found whole on disk, by file path. */
  private readonly stored = new Set<string>();

  /** Stores the part in the scope unless it is there already; returns the bytes written. */
  store(scopePath: string, part: SnapshotPart): number {
    const file = blobPath(scopePath, part.hash);
    if (this.stored.has(file)) return 0;
    const bytes = Buffer.byteLength(part.json);
    if (fs.statSync(file, { throwIfNoEntry: false })?.size !== bytes) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, part.json, 'utf8');
      this.stored.add(file);
      return bytes;
    }
    this.stored.add(file);
    return 0;
  }

  /** A part of the scope, checked against its name and validated; a missing or damaged part is `STORAGE_CORRUPT`. */
  read<T>(scopePath: string, hash: string, schema: ZodType<T>): T {
    const file = blobPath(scopePath, hash);
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      throw new StoredFileError(
        missing ? 'STORAGE_CORRUPT' : 'STORAGE_UNREADABLE',
        file,
        missing ? 'is missing from the request that names it' : `could not be read: ${String(error)}`,
        error,
      );
    }
    if (createHash('sha256').update(raw).digest('hex') !== hash) {
      throw new StoredFileError('STORAGE_CORRUPT', file, 'does not hold the content its name records', null);
    }
    const parsed = schema.safeParse(JSON.parse(raw) as unknown);
    if (!parsed.success) throw schemaValidationError(file, parsed.error.issues);
    return parsed.data;
  }

  /** Forgets what was stored under the given scopes, after they were deleted. */
  forget(scopePaths: readonly string[]): void {
    const prefixes = scopePaths.map((scopePath) => `${scopePath}${path.sep}`);
    for (const file of this.stored) if (prefixes.some((prefix) => file.startsWith(prefix))) this.stored.delete(file);
  }

  forgetAll(): void {
    this.stored.clear();
  }
}
