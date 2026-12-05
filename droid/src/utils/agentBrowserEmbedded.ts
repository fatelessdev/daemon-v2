import { spawnSync } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { readFile } from 'fs/promises';
import path from 'path';

import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import {
  getAgentBrowserIdleTimeout,
  getDesktopCdpPinningDiscovery,
} from '@factory/utils/agent-browser';
import { fetch as factoryFetch } from '@factory/utils/api/fetch';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import {
  AGENT_BROWSER_BINARY_SHA256,
  AGENT_BROWSER_EMBEDDED_FILES,
} from '@/generated/agent-browser/assets';
import { resolveAgentBrowserSocketDir } from '@/utils/agentBrowserCleanup';
import { BundledBinaryState } from '@/utils/enums';
import {
  AgentBrowserTabBindingSchema,
  DesktopTabCapabilitySchema,
} from '@/utils/schemas';
import type { BundledBinaryInspection } from '@/utils/types';

const VERSION_CHECK_TIMEOUT_MS = 10_000;

/** The session's persisted native pin choice, or undefined without one. */
async function readAgentBrowserPinChoice(
  socketDir: string,
  session: string
): Promise<boolean | undefined> {
  let status: 'unrecognized' | 'unreadable';
  try {
    // agent-browser 0.37.1 owns this version-tolerant {session}.target format.
    // Defer to its persisted pin preference; never maintain a second registry.
    const raw = await readFile(
      path.join(socketDir, `${session}.target`),
      'utf8'
    );
    const binding = AgentBrowserTabBindingSchema.safeParse(JSON.parse(raw));
    if (binding.success) return binding.data.pinned === true;
    status = 'unrecognized';
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    status = error instanceof SyntaxError ? 'unrecognized' : 'unreadable';
  }
  // Unknown future formats retain today's default-pin behavior without
  // logging a binding path, URL, token, or parse-error contents.
  logWarn('Agent-browser tab binding could not be recognized', {
    reason: status,
  });
  return undefined;
}

async function supportsDesktopTabLifecycle(
  discoveryUrl: string
): Promise<boolean> {
  try {
    const response = await factoryFetch(discoveryUrl, {
      signal: AbortSignal.timeout(200),
      redirect: 'error',
      requestType: 'external',
      throwOnHttpError: false,
    });
    if (!response.ok) {
      logWarn('Desktop tab capability probe returned a non-OK response', {
        statusCode: response.status,
      });
      return false;
    }
    const parsed = DesktopTabCapabilitySchema.safeParse(await response.json());
    if (!parsed.success) {
      logWarn('Desktop tab capability response could not be recognized', {
        reason: 'unrecognized',
      });
      return false;
    }
    return parsed.data['Factory-Tab-Lifecycle'] === true;
  } catch (error) {
    // Fetch errors can include the authenticated debugger URL.
    logWarn('Desktop tab capability probe failed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return false;
  }
}

/** Apply defaults after the originating identity and explicit overrides resolve. */
export async function applyAgentBrowserDefaults(
  command: string,
  env: NodeJS.ProcessEnv
): Promise<void> {
  const idleTimeout = getAgentBrowserIdleTimeout(command, env);
  if (idleTimeout !== undefined)
    env.AGENT_BROWSER_IDLE_TIMEOUT_MS = idleTimeout;

  const discovery = getDesktopCdpPinningDiscovery(command, env);
  const session = env.AGENT_BROWSER_SESSION;
  if (!discovery || !session) return;
  const socketDir = resolveAgentBrowserSocketDir(env);
  // agent-browser resolves a relative runtime directory against the command's
  // working directory, not the CLI's, so a binding read here could miss an
  // opt-out and re-pin it. Leave such commands unpinned.
  if (!path.isAbsolute(socketDir)) return;
  const pinned = await readAgentBrowserPinChoice(socketDir, session);
  if (!discovery.externalSession) {
    if (
      pinned === undefined &&
      (await supportsDesktopTabLifecycle(discovery.url))
    ) {
      // agent-browser attaches every command to AGENT_BROWSER_CDP. A pinned
      // read would open an empty tab, and an unpinned one would leave the
      // daemon on whatever desktop page it found, which the next pinned
      // command would then claim instead of opening its own.
      if (discovery.urlReadsOnly) delete env.AGENT_BROWSER_CDP;
      else env.AGENT_BROWSER_PIN_TAB = '1';
    }
    return;
  }
  // agent-browser keeps a pinned binding across connections, so another
  // browser would return tab_gone, and a first connection would save an
  // unpinned binding that stops later desktop commands from pinning.
  if (!(pinned ?? (await supportsDesktopTabLifecycle(discovery.url)))) return;
  env.AGENT_BROWSER_SESSION = discovery.externalSession;
  // The idle check does not treat `connect` as external, and an explicit
  // timeout would also expire this attachment to another browser.
  if (idleTimeout !== undefined) delete env.AGENT_BROWSER_IDLE_TIMEOUT_MS;
  // agent-browser attaches every command to AGENT_BROWSER_CDP before running
  // it, so `connect` would briefly drive the desktop first.
  if (!/AGENT_BROWSER_CDP/i.test(command)) delete env.AGENT_BROWSER_CDP;
}

function getFactoryDir(): string {
  return path.join(getFactoryHome(), getFactoryDirName());
}

export function getAgentBrowserSkillDataDir(): string {
  const factoryDir = getFactoryDir();
  return path.join(factoryDir, 'tools', 'agent-browser', 'skill-data');
}

function agentBrowserPaths() {
  const factoryDir = getFactoryDir();
  const binDir = path.join(factoryDir, 'bin');
  const toolDir = path.join(factoryDir, 'tools', 'agent-browser');
  const binaryName =
    process.platform === 'win32' ? 'agent-browser.exe' : 'agent-browser';
  return {
    binDir,
    toolDir,
    binaryPath: path.join(binDir, binaryName),
    skillDataDir: path.join(toolDir, 'skill-data'),
  };
}

/** Compares the on-disk binary with the SHA-256 recorded at build time. */
function needsAgentBrowserExtraction(
  binaryPath: string,
  skillDataDir: string
): boolean {
  if (!existsSync(binaryPath) || !existsSync(skillDataDir)) return true;
  const onDiskSha = createHash('sha256')
    .update(readFileSync(binaryPath))
    .digest('hex');
  return onDiskSha !== AGENT_BROWSER_BINARY_SHA256;
}

/**
 * The agent-browser {@link ensureAgentBrowserInstalled} would run, and
 * whether it would extract a copy first. Never extracts anything.
 */
export function inspectAgentBrowserBinary(): BundledBinaryInspection {
  const { binaryPath, skillDataDir } = agentBrowserPaths();
  if (!existsSync(binaryPath)) {
    return { state: BundledBinaryState.Missing, path: binaryPath };
  }
  return {
    state: needsAgentBrowserExtraction(binaryPath, skillDataDir)
      ? BundledBinaryState.Stale
      : BundledBinaryState.Current,
    path: binaryPath,
  };
}

export async function ensureAgentBrowserInstalled(): Promise<{
  commandPath: string;
  binaryPath: string;
}> {
  const { binDir, toolDir, binaryPath, skillDataDir } = agentBrowserPaths();

  if (needsAgentBrowserExtraction(binaryPath, skillDataDir)) {
    const lockPath = path.join(toolDir, '.extracting.lock');
    try {
      mkdirSync(toolDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });

      // Atomic lock: writeFileSync with 'wx' flag fails if file exists
      try {
        writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
      } catch {
        // Another process is extracting; wait briefly and assume it completes
        logInfo('[agent-browser] Waiting for another process to extract...');
        const sleep = (ms: number) =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, ms);
          });
        const start = Date.now();
        while (existsSync(lockPath) && Date.now() - start < 30000) {
          await sleep(100);
        }
        if (!existsSync(binaryPath) || !existsSync(skillDataDir)) {
          throw new Error(
            'agent-browser extraction by another process did not complete successfully'
          );
        }
        return { commandPath: binaryPath, binaryPath };
      }

      for (const f of AGENT_BROWSER_EMBEDDED_FILES) {
        let finalPath: string;
        if (f.outputName === 'agent-browser') {
          finalPath = binaryPath;
        } else {
          // skill-data files go under tools/agent-browser/
          finalPath = path.join(toolDir, f.outputName);
        }

        mkdirSync(path.dirname(finalPath), { recursive: true });

        if (f.outputName === 'agent-browser' && process.platform !== 'win32') {
          // A new inode avoids stale macOS code signatures and Linux ETXTBSY
          // when an earlier version is still running.
          const temporaryPath = `${finalPath}.${randomUUID()}.tmp`;
          try {
            writeFileSync(temporaryPath, readFileSync(f.embeddedPath), {
              flag: 'wx',
              mode: f.mode,
            });
            chmodSync(temporaryPath, f.mode);
            renameSync(temporaryPath, finalPath);
          } finally {
            rmSync(temporaryPath, { force: true });
          }
          continue;
        }

        // On Windows, writing over an existing file can fail
        if (process.platform === 'win32' && existsSync(finalPath)) {
          rmSync(finalPath, { force: true });
        }

        writeFileSync(finalPath, readFileSync(f.embeddedPath));

        if (process.platform !== 'win32') {
          const mode = 'mode' in f ? f.mode : 0o644;
          chmodSync(finalPath, mode);
        }
      }

      // Clean up stale directories from older versions
      const staleBinDir = path.join(toolDir, 'bin');
      if (existsSync(staleBinDir)) {
        rmSync(staleBinDir, { recursive: true, force: true });
      }
      const staleDistDir = path.join(toolDir, 'dist');
      if (existsSync(staleDistDir)) {
        rmSync(staleDistDir, { recursive: true, force: true });
      }
      const staleShaFile = path.join(toolDir, '.agent-browser-sha256.json');
      if (existsSync(staleShaFile)) {
        rmSync(staleShaFile, { force: true });
      }

      logInfo('[agent-browser] Extracted embedded agent-browser');
    } catch (error) {
      logWarn('[agent-browser] Failed to extract embedded files', {
        cause: error,
      });
      throw error;
    } finally {
      try {
        rmSync(lockPath, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  return { commandPath: binaryPath, binaryPath };
}

export async function ensureAgentBrowserAvailable(): Promise<{
  commandPath: string;
  version?: string;
}> {
  const { binaryPath } = await ensureAgentBrowserInstalled();
  const result = spawnSync(binaryPath, ['--version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: VERSION_CHECK_TIMEOUT_MS,
  });

  if (result.error) {
    const message = [
      'agent-browser availability check failed',
      result.error.message,
    ].join(': ');
    throw new MetaError(message, {
      path: binaryPath,
      errorMessage: result.error.message,
    });
  }

  if (result.status !== 0) {
    const stderr = result.stderr?.trim();
    const message = [
      'agent-browser availability check failed',
      `exit code ${result.status ?? 'unknown'}`,
      stderr,
    ]
      .filter(Boolean)
      .join(': ');
    throw new MetaError(message, {
      path: binaryPath,
      exitCode: result.status ?? undefined,
      stderr,
    });
  }

  const versionOutput = result.stdout?.trim() || result.stderr?.trim();
  const version = versionOutput?.split(/\r?\n/)[0];
  logInfo('[agent-browser] Availability check passed', {
    path: binaryPath,
    version,
  });

  return { commandPath: binaryPath, version };
}
