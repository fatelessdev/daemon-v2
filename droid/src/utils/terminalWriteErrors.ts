const BROKEN_TERMINAL_WRITE_CODES = new Set(['EIO', 'EPIPE', 'EBADF']);

interface ErrnoLike {
  code?: unknown;
  message?: unknown;
  syscall?: unknown;
}

function getTerminalWriteErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }

  const { code, message, syscall } = error as ErrnoLike;
  const messageCode =
    typeof message === 'string'
      ? message.match(/^([A-Z]+): .*, write$/)?.[1]
      : undefined;
  const writeCode = typeof code === 'string' ? code : messageCode;
  return syscall === undefined || syscall === 'write' ? writeCode : undefined;
}

export function isBrokenPipeWriteError(error: unknown): boolean {
  return getTerminalWriteErrorCode(error) === 'EPIPE';
}

export function isBrokenTerminalWriteError(error: unknown): boolean {
  const writeCode = getTerminalWriteErrorCode(error);
  return writeCode !== undefined && BROKEN_TERMINAL_WRITE_CODES.has(writeCode);
}
