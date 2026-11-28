import fs from 'node:fs';

/** Metadata captured from an open regular file. Rename can change ctime while preserving identity and bytes. */
export interface RdcOutputIdentity {
  path: string;
  fileId: string;
  version: string;
  changedAt: string;
}

export function rdcOutputIdentity(file: string, stat: fs.BigIntStats): RdcOutputIdentity {
  return {
    path: file,
    fileId: [stat.dev, stat.ino, stat.birthtimeNs].join(':'),
    version: [stat.size, stat.mtimeNs].join(':'),
    changedAt: String(stat.ctimeNs),
  };
}

export function readRdcOutputIdentity(file: string): RdcOutputIdentity | undefined {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    return stat.isFile() ? rdcOutputIdentity(file, stat) : undefined;
  } finally {
    fs.closeSync(fd);
  }
}

export function sameRdcOutput(
  expected: RdcOutputIdentity,
  actual: RdcOutputIdentity | undefined,
  moved = false,
): boolean {
  return (
    expected.fileId === actual?.fileId &&
    expected.version === actual.version &&
    (moved || expected.changedAt === actual.changedAt)
  );
}
