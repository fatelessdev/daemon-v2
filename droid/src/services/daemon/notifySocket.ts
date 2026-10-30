/**
 * Native `sd_notify` datagram sender.
 *
 * systemd's notification socket (`$NOTIFY_SOCKET`) is an `AF_UNIX`,
 * `SOCK_DGRAM` socket. Neither `node:dgram` (UDP only) nor `Bun.udpSocket`
 * (IP only) can open a unix datagram client socket, which is why the daemon
 * historically shelled out to `systemd-notify(1)`. That subprocess sends the
 * datagram from a child PID, forcing the unit to `NotifyAccess=all` -- which in
 * turn lets ANY child in the cgroup kill the daemon.
 *
 * Here we send the datagram directly from the daemon's own process via a small
 * `bun:ffi` binding to libc (`socket`/`connect`/`send`/`close`), so the
 * notification's source PID is the main process and the unit can be tightened
 * to `NotifyAccess=main`.
 *
 * The `bun:ffi` import is dynamic so this module stays import-safe under Node
 * (Vitest); the native path only runs under the compiled Bun daemon when
 * `$NOTIFY_SOCKET` is present, and unit tests mock it.
 */
import { MetaError } from '@factory/logging/errors';

const AF_UNIX = 1;
const SOCK_DGRAM = 2;
/** `sizeof(struct sockaddr_un.sun_path)` on Linux. */
const SUN_PATH_MAX = 108;
/** Offset of `sun_path` within `struct sockaddr_un` (`sizeof(sun_family)`). */
const SUN_PATH_OFFSET = 2;

/**
 * Encode a `$NOTIFY_SOCKET` value into a `struct sockaddr_un` byte buffer and
 * its effective `addrlen`.
 *
 * Filesystem paths are NUL-terminated (the terminator is counted in
 * `addrLen`). A leading `@` selects the Linux abstract namespace: the `@` is
 * replaced by a leading NUL byte and the remainder is NOT NUL-terminated, per
 * the sd_notify(3) convention.
 */
export function buildSockAddrUn(socketPath: string): {
  addr: Uint8Array;
  addrLen: number;
} {
  if (!socketPath) {
    throw new MetaError('NOTIFY_SOCKET path is empty', {});
  }

  const addr = new Uint8Array(SUN_PATH_OFFSET + SUN_PATH_MAX);
  new DataView(addr.buffer).setUint16(0, AF_UNIX, true);

  const isAbstract = socketPath.startsWith('@');
  const name = isAbstract ? socketPath.slice(1) : socketPath;
  const nameBytes = new TextEncoder().encode(name);

  if (isAbstract) {
    // Leading NUL byte (already zero from allocation) then the name, no
    // trailing NUL. sun_path budget therefore excludes the terminator.
    if (nameBytes.length + 1 > SUN_PATH_MAX) {
      throw new MetaError('NOTIFY_SOCKET abstract name too long', {
        path: socketPath,
      });
    }
    addr.set(nameBytes, SUN_PATH_OFFSET + 1);
    return { addr, addrLen: SUN_PATH_OFFSET + 1 + nameBytes.length };
  }

  // Filesystem path with a trailing NUL terminator.
  if (nameBytes.length + 1 > SUN_PATH_MAX) {
    throw new MetaError('NOTIFY_SOCKET path too long', { path: socketPath });
  }
  addr.set(nameBytes, SUN_PATH_OFFSET);
  return { addr, addrLen: SUN_PATH_OFFSET + nameBytes.length + 1 };
}

/**
 * Send a single sd_notify datagram (e.g. `READY=1`) to the systemd
 * notification socket at `socketPath`. Throws on any libc-level failure so the
 * caller can decide how to handle it (the daemon warns and continues).
 */
export async function sendNotifyDatagram(
  socketPath: string,
  payload: string
): Promise<void> {
  // Indirect specifier so Vite's import-analysis (Vitest) does not try to
  // resolve the Bun builtin at transform time; it is only ever imported by the
  // compiled Bun daemon at runtime. The type-only `import('bun:ffi')` is erased
  // at transform, so it keeps full typing without a runtime resolution.
  const bunFfiSpecifier = 'bun:ffi';
  const { dlopen, FFIType, ptr, read } = (await import(
    bunFfiSpecifier
  )) as typeof import('bun:ffi');

  // `libc.so.6` is the glibc soname, so this assumes a glibc base image. On a
  // non-glibc image (musl/Alpine) this dlopen throws; the caller degrades to a
  // warn-only no-op, so READY=1 never sends and `systemctl start` blocks to
  // `TimeoutStartSec` (the box fails to come up). The E2B computer image is
  // glibc -- revisit this if the base image ever changes.
  const libc = dlopen('libc.so.6', {
    socket: {
      args: [FFIType.i32, FFIType.i32, FFIType.i32],
      returns: FFIType.i32,
    },
    connect: {
      args: [FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
    send: {
      args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.i32],
      returns: FFIType.i64,
    },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    // glibc exposes errno through a thread-local accessor; read it so a
    // failure carries the real errno rather than the uninformative -1 return.
    __errno_location: { args: [], returns: FFIType.ptr },
  });

  const readErrno = (): number => {
    try {
      const errnoPtr = libc.symbols.__errno_location();
      return errnoPtr ? read.i32(errnoPtr) : -1;
    } catch {
      return -1;
    }
  };

  try {
    const fd = libc.symbols.socket(AF_UNIX, SOCK_DGRAM, 0);
    if (fd < 0) {
      throw new MetaError('socket(AF_UNIX, SOCK_DGRAM) failed', {
        code: readErrno(),
        errnoSyscall: 'socket',
        path: socketPath,
      });
    }
    try {
      const { addr, addrLen } = buildSockAddrUn(socketPath);
      const connectResult = libc.symbols.connect(fd, ptr(addr), addrLen);
      if (connectResult < 0) {
        throw new MetaError('connect() failed', {
          code: readErrno(),
          errnoSyscall: 'connect',
          path: socketPath,
        });
      }
      const bytes = new TextEncoder().encode(payload);
      const sent = libc.symbols.send(fd, ptr(bytes), BigInt(bytes.length), 0);
      if (sent < 0n) {
        throw new MetaError('send() failed', {
          code: readErrno(),
          errnoSyscall: 'send',
          path: socketPath,
        });
      }
    } finally {
      libc.symbols.close(fd);
    }
  } finally {
    libc.close();
  }
}
