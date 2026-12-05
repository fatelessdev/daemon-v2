import { spawn as spawnChild } from 'node:child_process';

import { MetaError } from '@factory/logging/errors';
import {
  ExecutableProbeStatus,
  probeExecutable,
  withWorkloadCgroup,
} from '@factory/runtime/shell';

import { spawnWindowsJobFamily } from '@/mcp/clients/windowsJobFamily';
import {
  MCP_SERVER_EOF_GRACE_MS,
  MCP_SERVER_KILL_GRACE_MS,
} from '@/mcp/constants';
import { McpStdioStartupFailureReason } from '@/mcp/enums';
import type { StdioFamily, StdioFamilySpec } from '@/mcp/types';
import { mcpCommandBasename } from '@/mcp/utils';

import type { ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

/**
 * Runs from the server's own `/bin/sh` before it execs the server, so the
 * guard shares the server's new process group, whose id is the server's
 * pid, and `kill 0` reaches every process left in it. The guard is its own
 * sh with its own argv, so `pkill -f` on the server's arguments cannot remove
 * it; it ignores TERM so the group TERM cannot either. It blocks on fd 3,
 * the lifeline only the owner holds the other end of, and holds none of the
 * server's stdio. PATH is pinned so a server env without `sleep` on its PATH
 * keeps the grace.
 */
const POSIX_GUARD = `PATH=/usr/bin:/bin:$PATH /bin/sh -c 'trap "" TERM; read -r _ <&3; sleep ${MCP_SERVER_EOF_GRACE_MS / 1000}; kill -s TERM 0; sleep ${MCP_SERVER_KILL_GRACE_MS / 1000}; kill -s KILL 0' droid-mcp-guard </dev/null >/dev/null 2>&1 & exec "$@" 3<&-`;

/** Shaped like the error a direct spawn of a missing command rejects with. */
function missingCommandError(command: string): NodeJS.ErrnoException {
  return Object.assign(
    new MetaError('spawn ENOENT', {
      command: mcpCommandBasename(command),
      reason: McpStdioStartupFailureReason.MissingExecutable,
    }),
    { code: 'ENOENT', errno: -2, syscall: 'spawn' }
  );
}

/** Shaped like a native spawn failure for an existing but unexecutable target. */
function inaccessibleCommandError(
  command: string,
  code = 'EACCES'
): NodeJS.ErrnoException {
  return Object.assign(
    new MetaError(`spawn ${code}`, {
      command: mcpCommandBasename(command),
    }),
    {
      code,
      ...(code === 'EACCES' ? { errno: -13 } : {}),
      syscall: 'spawn',
    }
  );
}

function assertPosixExecutable(
  command: string,
  options: { cwd?: string; env: Record<string, string> }
): void {
  const probe = probeExecutable(command, options);
  if (probe.status === ExecutableProbeStatus.Missing) {
    throw missingCommandError(command);
  }
  if (probe.status === ExecutableProbeStatus.Inaccessible) {
    throw inaccessibleCommandError(command, probe.code);
  }
}

function observe(child: ChildProcess): {
  spawned: StdioFamily['spawned'];
  exited: StdioFamily['exited'];
} {
  const spawned = new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  const exited = new Promise<Awaited<StdioFamily['exited']>>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    spawned.catch(() => resolve({ code: null, signal: null }));
  });
  return { spawned, exited };
}

/**
 * The root is the group leader of a new session (`detached`), and the guard
 * reads the lifeline at fd 3. Releasing ends the server's stdin and the
 * owner's end of the lifeline; the kernel closes both when the owner dies.
 * Node destroys only stdin when a child exits, so root exit releases the
 * lifeline here: descendants of a root that crashed are ended too.
 */
function spawnPosixFamily({
  command,
  args,
  env,
  cwd,
  targetCommand,
}: StdioFamilySpec): StdioFamily {
  if (targetCommand !== undefined && targetCommand !== command) {
    assertPosixExecutable(targetCommand, { cwd, env });
  }
  assertPosixExecutable(command, { cwd, env });
  const child = spawnChild(
    '/bin/sh',
    ['-c', withWorkloadCgroup(POSIX_GUARD), 'droid-mcp', command, ...args],
    { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'ignore', 'pipe'] }
  );
  const stdin = child.stdin as Writable;
  const lifeline = child.stdio[3] as Writable;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    stdin.end();
    lifeline.destroy();
  };
  lifeline.once('error', release);
  child.once('exit', release);
  return {
    pid: child.pid,
    stdin,
    stdout: child.stdout as Readable,
    ...observe(child),
    release,
  };
}

/**
 * Starts a stdio MCP server as a family. Throws, or rejects `spawned`, with
 * a native-shaped spawn error when the command cannot start.
 */
export function spawnStdioFamily(spec: StdioFamilySpec): StdioFamily {
  return process.platform === 'win32'
    ? spawnWindowsJobFamily(spec)
    : spawnPosixFamily(spec);
}
