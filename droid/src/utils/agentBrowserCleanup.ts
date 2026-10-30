import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

import { logInfo } from '@factory/logging';

const SOCKET_SUFFIX = '.sock';
const PER_SOCKET_TIMEOUT_MS = 250;

// agent-browser's dirs::home_dir() asks Windows for the account's profile
// folder (FOLDERID_Profile) and ignores %USERPROFILE%; libuv's userInfo()
// reads the same profile from the process token.
function windowsProfileDir(): string {
  try {
    return os.userInfo().homedir;
  } catch {
    return os.homedir();
  }
}

/**
 * Resolve the directory agent-browser stores its runtime files in, mirroring
 * the daemon's own precedence:
 *   1. $AGENT_BROWSER_SOCKET_DIR
 *   2. $XDG_RUNTIME_DIR/agent-browser
 *   3. ~/.agent-browser
 * A namespace scopes that directory under namespaces/<normalized name>/run.
 */
export function resolveAgentBrowserSocketDir(env: NodeJS.ProcessEnv): string {
  const home =
    process.platform === 'win32'
      ? windowsProfileDir()
      : env.HOME || os.homedir();
  const base =
    env.AGENT_BROWSER_SOCKET_DIR ||
    (env.XDG_RUNTIME_DIR
      ? path.join(env.XDG_RUNTIME_DIR, 'agent-browser')
      : path.join(home, '.agent-browser'));
  // Match native sanitize_session_component, including separator runs and
  // per-character lowercase rather than contextual whole-string lowercase.
  let namespace = '';
  let separator = false;
  for (const char of env.AGENT_BROWSER_NAMESPACE ?? '') {
    if (/[\p{Alphabetic}\p{Number}]/u.test(char)) {
      namespace += char.toLowerCase();
      separator = false;
    } else if (namespace && !separator) {
      namespace += char === '_' ? '_' : '-';
      separator = true;
    }
  }
  namespace = namespace.replace(/[-_]$/, '');
  return namespace ? path.join(base, 'namespaces', namespace, 'run') : base;
}

/**
 * Probe one socket and unlink it only when it is confirmed stale and unchanged.
 */
function removeStaleSocket(socketPath: string): Promise<void> {
  let originalStats: fs.Stats;
  try {
    originalStats = fs.lstatSync(socketPath);
    if (!originalStats.isSocket()) return Promise.resolve();
  } catch {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let resolved = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    let socket: net.Socket | undefined;

    const done = () => {
      if (resolved) return;
      resolved = true;
      if (timeout) clearTimeout(timeout);
      socket?.destroy();
      resolve();
    };

    socket = net.createConnection({ path: socketPath });

    timeout = setTimeout(done, PER_SOCKET_TIMEOUT_MS);
    timeout.unref();

    socket.once('connect', done);

    socket.once('error', (error) => {
      if ('code' in error && error.code === 'ECONNREFUSED') {
        try {
          const currentStats = fs.lstatSync(socketPath);
          if (
            currentStats.isSocket() &&
            currentStats.dev === originalStats.dev &&
            currentStats.ino === originalStats.ino
          ) {
            fs.unlinkSync(socketPath);
          }
        } catch {
          // Socket was already removed.
        }
      }
      done();
    });

    socket.once('close', done);
  });
}

/**
 * Scan the agent-browser socket directory and remove orphaned socket files.
 * Listening daemons are never closed.
 *
 * This is intentionally best-effort: errors are ignored.
 */
export async function cleanupAgentBrowserDaemons(): Promise<void> {
  // Windows uses TCP, not Unix sockets — skip for now.
  if (process.platform === 'win32') return;

  const dir = resolveAgentBrowserSocketDir(process.env);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }

  const socketPaths = entries
    .filter((entry) => entry.endsWith(SOCKET_SUFFIX))
    .map((entry) => path.join(dir, entry));

  if (socketPaths.length === 0) return;

  logInfo('[agent-browser-cleanup] Found socket candidates', {
    count: socketPaths.length,
  });

  await Promise.allSettled(socketPaths.map(removeStaleSocket));

  logInfo('[agent-browser-cleanup] Cleanup complete');
}
