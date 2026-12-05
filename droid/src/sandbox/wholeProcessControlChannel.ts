/**
 * wholeProcessControlChannel — duplex, multiplexed IPC between the unsandboxed
 * supervisor and the sandboxed child over a single inherited file descriptor.
 *
 * The channel replaces the prior guard-token + named-FIFO bridge. Its trust
 * anchor is capability possession: the supervisor creates a socketpair before
 * spawning the child and hands one end to the child as an inherited fd. The
 * child cannot forge that fd, and (verified empirically on macOS seatbelt and
 * the Linux bwrap chain, node + bun) the fd is NOT inherited by the child's own
 * tool descendants, so no bearer secret ever lands in descendant-readable env,
 * argv, or filesystem state. Every frame that arrives is therefore already
 * authenticated by the endpoint it came from; no HMAC is required.
 *
 * Wire format: newline-delimited JSON frames, multiplexed by `kind` and
 * correlated by `id`:
 *   { v: 1, t: 'req', id, kind, payload }
 *   { v: 1, t: 'res', id, kind, ok, payload?, error? }
 *
 * Both endpoints may originate requests and serve incoming ones:
 *   - supervisor originates `network_permission`, `terminal_resize`; serves
 *     `attest`, `credential`, `org_settings_cache`, `user_settings_file`,
 *     `user_settings_file_guarded`, `exit_spool`
 *   - child originates `attest`, `credential`, `org_settings_cache`,
 *     `user_settings_file`, `user_settings_file_guarded`, `exit_spool`;
 *     serves `network_permission`, `terminal_resize`
 *
 * A peer answers a kind it has no handler for with a refusal, so a new kind
 * is how a sender learns an older peer cannot honor a request.
 */

import { read as fsRead, write as fsWrite } from 'fs';
import { StringDecoder } from 'string_decoder';

import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { DROID_WHOLE_PROCESS_SANDBOX_CONTROL_FD_ENV } from '@/sandbox/constants';
import type { UserSettingsFileRequestKind } from '@/sandbox/enums';
import type {
  ProcessEnv,
  SandboxedChildLaunchStdio,
  SandboxedChildStdio,
} from '@/sandbox/types';

import type { Duplex } from 'stream';

type ControlRequestKind =
  | 'network_permission'
  | 'attest'
  | 'credential'
  | 'org_settings_cache'
  | `${UserSettingsFileRequestKind}`
  | 'exit_spool'
  | 'terminal_resize';

const CONTROL_FRAME_VERSION = 1;
// Bound the reassembly buffer so a malformed peer that never emits a newline
// cannot drive unbounded memory growth. Most frames are small JSON objects;
// the large one is a sealed exit spool, whose cloud sync writes carry whole
// messages.
const CONTROL_BUFFER_LIMIT = 64 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

interface ControlFrame {
  v: number;
  t: 'req' | 'res';
  id: string;
  kind: string;
  payload?: unknown;
  ok?: boolean;
  error?: string;
}

type ControlRequestHandler = (payload: unknown) => Promise<unknown> | unknown;

interface ControlTransport {
  send(line: string): void;
  onLine(handler: (line: string) => void): void;
  onClose(handler: () => void): void;
  close(): void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Frame router shared by both endpoints. Owns request correlation, handler
 * dispatch, and lifecycle; the byte transport is injected so the supervisor
 * (Node stream) and child (raw fd) share identical protocol semantics.
 */
export class WholeProcessControlChannel {
  private readonly transport: ControlTransport;

  private readonly handlers = new Map<string, ControlRequestHandler>();

  private readonly pending = new Map<string, PendingRequest>();

  private sequence = 0;

  private closed = false;

  constructor(transport: ControlTransport) {
    this.transport = transport;
    transport.onLine((line) => {
      void this.handleLine(line);
    });
    transport.onClose(() => this.handleClose());
  }

  registerHandler(
    kind: ControlRequestKind,
    handler: ControlRequestHandler
  ): void {
    this.handlers.set(kind, handler);
  }

  async request<T>(
    kind: ControlRequestKind,
    payload: unknown,
    timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS
  ): Promise<T> {
    if (this.closed) {
      throw new Error('whole-process control channel is closed');
    }
    const id = `${process.pid}-${(this.sequence += 1)}-${Date.now()}`;
    const frame: ControlFrame = {
      v: CONTROL_FRAME_VERSION,
      t: 'req',
      id,
      kind,
      payload,
    };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new MetaError('whole-process control request timed out', {
            name: kind,
          })
        );
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      try {
        this.transport.send(`${JSON.stringify(frame)}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.transport.close();
    this.handleClose();
  }

  private async handleLine(line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let frame: ControlFrame;
    try {
      frame = JSON.parse(trimmed) as ControlFrame;
    } catch {
      return;
    }
    if (frame.v !== CONTROL_FRAME_VERSION || typeof frame.id !== 'string') {
      return;
    }
    if (frame.t === 'res') {
      this.resolvePending(frame);
      return;
    }
    if (frame.t === 'req' && typeof frame.kind === 'string') {
      await this.dispatchRequest(frame);
    }
  }

  private resolvePending(frame: ControlFrame): void {
    const pending = this.pending.get(frame.id);
    if (!pending) {
      return;
    }
    this.pending.delete(frame.id);
    clearTimeout(pending.timer);
    if (frame.ok === false) {
      pending.reject(
        new Error(frame.error ?? 'whole-process control request failed')
      );
      return;
    }
    pending.resolve(frame.payload);
  }

  private async dispatchRequest(frame: ControlFrame): Promise<void> {
    const handler = this.handlers.get(frame.kind);
    let response: ControlFrame;
    if (!handler) {
      response = {
        v: CONTROL_FRAME_VERSION,
        t: 'res',
        id: frame.id,
        kind: frame.kind,
        ok: false,
        error: `no handler for '${frame.kind}'`,
      };
    } else {
      try {
        const result = await handler(frame.payload);
        response = {
          v: CONTROL_FRAME_VERSION,
          t: 'res',
          id: frame.id,
          kind: frame.kind,
          ok: true,
          payload: result,
        };
      } catch (error) {
        response = {
          v: CONTROL_FRAME_VERSION,
          t: 'res',
          id: frame.id,
          kind: frame.kind,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    try {
      this.transport.send(`${JSON.stringify(response)}\n`);
    } catch (error) {
      logWarn('[Sandbox] Failed to send control channel response', {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private handleClose(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('whole-process control channel closed'));
    }
    this.pending.clear();
  }
}

function createLineBuffer(
  onLine: () => (line: string) => void
): (chunk: Buffer) => void {
  // Decode on a StringDecoder rather than per-chunk toString('utf8'): a raw
  // read/socket chunk can split a multi-byte UTF-8 code point at its boundary,
  // and decoding each half independently yields U+FFFD replacement chars that
  // corrupt the frame. StringDecoder buffers the trailing partial sequence
  // across chunks so multi-byte payloads (IDN hosts, unicode error text) survive.
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  return (chunk: Buffer): void => {
    buffer += decoder.write(chunk);
    // Drain complete (newline-terminated) frames first so a chunk that tips the
    // buffer past the cap does not discard already-complete frames sitting in
    // front of an oversized, un-terminated tail.
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      onLine()(line);
      newlineIndex = buffer.indexOf('\n');
    }
    if (buffer.length > CONTROL_BUFFER_LIMIT) {
      // Drop the oversized, un-terminated remainder rather than grow without
      // bound; a well-behaved peer always terminates frames with a newline.
      buffer = '';
    }
  };
}

/**
 * The three standard streams, an `ipc` slot only when the launcher mirrors an
 * inherited IPC channel onto the child, then the control pipe as the last
 * descriptor. The child reads the control index from env, so the root
 * supervisor and every descendant launch share this one layout rule.
 */
export function buildSandboxedChildStdio(
  standardStreams: 'inherit' | 'pipe',
  enableIpc: boolean
): SandboxedChildLaunchStdio {
  const stdio: SandboxedChildStdio = enableIpc
    ? [standardStreams, standardStreams, standardStreams, 'ipc', 'pipe']
    : [standardStreams, standardStreams, standardStreams, 'pipe'];
  return { stdio, controlFd: stdio.length - 1 };
}

/**
 * Supervisor endpoint over the Node duplex stream exposed by the child's
 * control pipe (the last stdio slot, see {@link buildSandboxedChildStdio}).
 * Runs unsandboxed, so the ordinary stream API is available.
 */
export function createSupervisorControlChannel(
  stream: Duplex
): WholeProcessControlChannel {
  let lineHandler: ((line: string) => void) | undefined;
  let closeHandler: (() => void) | undefined;
  const feed = createLineBuffer(() => (line) => lineHandler?.(line));

  stream.on('data', (chunk: Buffer | string) => {
    feed(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  });
  stream.on('close', () => closeHandler?.());
  stream.on('error', () => closeHandler?.());

  const transport: ControlTransport = {
    send: (line) => {
      stream.write(line);
    },
    onLine: (handler) => {
      lineHandler = handler;
    },
    onClose: (handler) => {
      closeHandler = handler;
    },
    close: () => {
      try {
        stream.destroy();
      } catch {
        // best-effort teardown
      }
    },
  };
  return new WholeProcessControlChannel(transport);
}

function readFromFd(fd: number, buffer: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    fsRead(fd, buffer, 0, buffer.length, null, (error, bytesRead) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(bytesRead);
    });
  });
}

function writeAllToFd(fd: number, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    let offset = 0;
    const writeNext = (): void => {
      if (offset >= data.length) {
        resolve();
        return;
      }
      fsWrite(
        fd,
        data,
        offset,
        data.length - offset,
        null,
        (error, written) => {
          if (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'EAGAIN' || code === 'EINTR') {
              setTimeout(writeNext, 5);
              return;
            }
            reject(error);
            return;
          }
          offset += written;
          writeNext();
        }
      );
    };
    writeNext();
  });
}

/**
 * Child endpoint over the raw inherited fd. The child is sandboxed: net.Socket
 * on an inherited fd is unreliable under Bun (release builds are Bun-compiled),
 * and creating new sockets is blocked by seccomp/seatbelt. Async `fs` read/
 * write on the integer fd uses only read()/write() syscalls (allowed) and is
 * served on the runtime threadpool, so a blocking read never stalls the JS
 * event loop. Verified on macOS + the Linux chain, node + bun.
 */
function createChildControlChannel(fd: number): WholeProcessControlChannel {
  let lineHandler: ((line: string) => void) | undefined;
  let closeHandler: (() => void) | undefined;
  let closed = false;
  let writeChain: Promise<void> = Promise.resolve();
  const feed = createLineBuffer(() => (line) => lineHandler?.(line));

  const readLoop = async (): Promise<void> => {
    const buffer = Buffer.alloc(65_536);
    while (!closed) {
      let bytesRead: number;
      try {
        bytesRead = await readFromFd(fd, buffer);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EINTR' || code === 'EAGAIN') {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 5);
          });
          continue;
        }
        break;
      }
      if (bytesRead === 0) {
        break;
      }
      feed(buffer.subarray(0, bytesRead));
    }
    closed = true;
    closeHandler?.();
  };

  const transport: ControlTransport = {
    send: (line) => {
      const data = Buffer.from(line, 'utf8');
      writeChain = writeChain
        .then(() => writeAllToFd(fd, data))
        .catch((error) => {
          logWarn('[Sandbox] Failed to write control channel frame', {
            cause: error instanceof Error ? error.message : String(error),
          });
        });
    },
    onLine: (handler) => {
      lineHandler = handler;
      void readLoop();
    },
    onClose: (handler) => {
      closeHandler = handler;
    },
    close: () => {
      // Flag-only: this is a process-lifetime singleton (fd reclaimed at exit).
      // closeSync(fd) here would race the parked threadpool read (fd reuse).
      closed = true;
    },
  };
  return new WholeProcessControlChannel(transport);
}

let childControlChannel: WholeProcessControlChannel | null = null;

/**
 * Lazily create the process-wide child control channel from the inherited fd.
 * Shared by the permission responder, credential broker, org settings cache
 * broker, user settings file broker, and attestation so a single duplex fd
 * multiplexes all of them.
 * Returns null when the current process was not launched with a control fd
 * (i.e. it is not a sandboxed child).
 */
export function getChildControlChannel(
  env: ProcessEnv = process.env
): WholeProcessControlChannel | null {
  if (childControlChannel) {
    return childControlChannel;
  }
  const raw = env[DROID_WHOLE_PROCESS_SANDBOX_CONTROL_FD_ENV];
  const fd = raw ? Number(raw) : Number.NaN;
  if (!Number.isInteger(fd) || fd < 3) {
    return null;
  }
  childControlChannel = createChildControlChannel(fd);
  return childControlChannel;
}

/** Test-only reset of the child channel singleton. */
export function resetChildControlChannelForTests(): void {
  childControlChannel?.close();
  childControlChannel = null;
}
