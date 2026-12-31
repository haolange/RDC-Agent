import fs from 'node:fs';

/** Metadata captured from an open regular file. Rename can change ctime while preserving identity and bytes. */
export interface GpuOutputIdentity {
  path: string;
  fileId: string;
  version: string;
  changedAt: string;
}

export function gpuOutputIdentity(file: string, stat: fs.BigIntStats): GpuOutputIdentity {
  return {
    path: file,
    fileId: [stat.dev, stat.ino, stat.birthtimeNs].join(':'),
    version: [stat.size, stat.mtimeNs].join(':'),
    changedAt: String(stat.ctimeNs),
  };
}

export function readGpuOutputIdentity(file: string): GpuOutputIdentity | undefined {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    return stat.isFile() ? gpuOutputIdentity(file, stat) : undefined;
  } finally {
    fs.closeSync(fd);
  }
}

export function sameGpuOutput(
  expected: GpuOutputIdentity,
  actual: GpuOutputIdentity | undefined,
  moved = false,
): boolean {
  return (
    expected.fileId === actual?.fileId &&
    expected.version === actual.version &&
    (moved || expected.changedAt === actual.changedAt)
  );
}
