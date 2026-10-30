import fs from 'node:fs';

function getOptionalOpenFlag(flag: 'O_NONBLOCK'): number {
  const constants: Record<string, number> = fs.constants;
  const value = constants[flag];
  return typeof value === 'number' ? value : 0;
}

// Symlinks are followed deliberately: settings files are commonly
// symlink-managed and the path resolvers upstream accept them. Regular-file
// enforcement happens atomically on the opened descriptor via fstat, and
// O_NONBLOCK keeps a FIFO target from blocking the open.
function getReadFlags(): number {
  return fs.constants.O_RDONLY + getOptionalOpenFlag('O_NONBLOCK');
}

function getReadBufferSize(fileSize: number, maxBytes: number): number {
  return Math.min(fileSize, maxBytes) + 1;
}

/**
 * Opens and reads one regular file with a byte cap. `content` is `undefined`
 * when the opened path is not a regular file, exceeds `maxBytes`, or changed
 * size mid-read; open/stat errors propagate to the caller for
 * missing-vs-error classification.
 */
export async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number
): Promise<{ content: string | undefined; stats: fs.Stats }> {
  const file = await fs.promises.open(filePath, getReadFlags());
  try {
    const stats = await file.stat();
    if (!stats.isFile() || stats.size > maxBytes) {
      return { content: undefined, stats };
    }
    const buffer = Buffer.allocUnsafe(getReadBufferSize(stats.size, maxBytes));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return {
      content:
        bytesRead === stats.size
          ? buffer.toString('utf8', 0, bytesRead)
          : undefined,
      stats,
    };
  } finally {
    await file.close();
  }
}

/** Synchronous variant of {@link readBoundedRegularFile} for first-frame probes. */
export function readBoundedRegularFileSync(
  filePath: string,
  maxBytes: number
): { content: string | undefined; stats: fs.Stats } {
  const descriptor = fs.openSync(filePath, getReadFlags());
  try {
    const stats = fs.fstatSync(descriptor);
    if (!stats.isFile() || stats.size > maxBytes) {
      return { content: undefined, stats };
    }
    const buffer = Buffer.allocUnsafe(getReadBufferSize(stats.size, maxBytes));
    const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    return {
      content:
        bytesRead === stats.size
          ? buffer.toString('utf8', 0, bytesRead)
          : undefined,
      stats,
    };
  } finally {
    fs.closeSync(descriptor);
  }
}
