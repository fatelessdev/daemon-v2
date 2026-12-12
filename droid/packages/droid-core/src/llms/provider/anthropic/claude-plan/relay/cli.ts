import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import type { ChildProcessWithoutNullStreams } from 'node:child_process';

/**
 * How the relay launches the user's logged-in `claude`: where it is, its
 * command line and its environment (docs/claude-plan-relay.md, "Design").
 * Built from pi-claude-code's `src/claude-cli.ts` and `src/env.ts` (MIT),
 * minus its MCP server: Claude Code gets a made-up reply, so it never needs
 * a tool.
 */

const IS_WINDOWS = process.platform === 'win32';

/** The executable named by `DAEMON_CLAUDE_EXECUTABLE`, else `claude` on PATH, else the native installer's. */
export function locateClaude(): string | undefined {
  const override = process.env.DAEMON_CLAUDE_EXECUTABLE?.trim();
  if (override) return existsSync(override) ? override : undefined;
  const names = IS_WINDOWS
    ? ['claude.exe', 'claude.cmd', 'claude.bat']
    : ['claude'];
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir.replace(/^"|"$/g, ''), name);
      if (existsSync(candidate)) return candidate;
    }
  }
  const native = join(
    homedir(),
    '.local',
    'bin',
    IS_WINDOWS ? 'claude.exe' : 'claude'
  );
  return existsSync(native) ? native : undefined;
}

let scratch: { root: string; cwd: string; stub: string; settings: string } | undefined;

/** An empty working folder, the one-line system prompt and empty settings, made once per process. */
function scratchFiles(): { root: string; cwd: string; stub: string; settings: string } {
  if (scratch && existsSync(scratch.cwd) && existsSync(scratch.stub)) {
    return scratch;
  }
  const root = mkdtempSync(join(tmpdir(), 'daemon-claude-plan-'));
  const stub = join(root, 'system.txt');
  writeFileSync(stub, 'You relay one request.\n');
  const settings = join(root, 'settings.json');
  writeFileSync(settings, '{}');
  scratch = { root, cwd: mkdtempSync(join(root, 'work-')), stub, settings };
  return scratch;
}

/** Removes the process's scratch folder after workers have exited. */
export function removeScratchFiles(): void {
  const root = scratch?.root;
  scratch = undefined;
  if (!root) return;
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows may hold a handle briefly (EBUSY); exit cleanup must not throw.
  }
}

export function claudeArgs(model: string): string[] {
  const { stub, settings } = scratchFiles();
  return [
    '-p',
    '--model',
    model,
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--tools',
    '',
    '--system-prompt-file',
    stub,
    '--settings',
    settings,
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--max-turns',
    '1',
    '--permission-mode',
    'dontAsk',
    '--no-session-persistence',
  ];
}

/**
 * Claude Code's environment. Everything that would point it somewhere other
 * than the relay, or bill something other than the plan login (an API key, a
 * token, a base URL, Bedrock, Vertex, Foundry), is removed; so are the
 * markers of a Claude Code session the daemon itself may run under. Then
 * every background call is switched off, so its one request is the turn.
 */
export function claudeEnv(baseUrl: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (
      upper === 'ANTHROPIC_API_KEY' ||
      upper === 'ANTHROPIC_AUTH_TOKEN' ||
      upper.startsWith('ANTHROPIC_BASE_URL') ||
      upper === 'ANTHROPIC_CUSTOM_HEADERS' ||
      upper === 'ANTHROPIC_MODEL' ||
      upper.startsWith('ANTHROPIC_DEFAULT_') ||
      upper.startsWith('ANTHROPIC_BEDROCK') ||
      upper.startsWith('ANTHROPIC_VERTEX') ||
      upper.startsWith('ANTHROPIC_FOUNDRY') ||
      upper === 'CLAUDECODE' ||
      upper.startsWith('CLAUDE_CODE_') ||
      upper === 'HTTP_PROXY' ||
      upper === 'HTTPS_PROXY' ||
      upper === 'ALL_PROXY'
    ) {
      continue;
    }
    env[key] = value;
  }
  Object.assign(env, {
    ANTHROPIC_BASE_URL: baseUrl,
    // Loopback must not go through a proxy.
    NO_PROXY: '127.0.0.1,localhost',
    CLAUDE_CODE_ENTRYPOINT: 'daemon',
    ENABLE_TOOL_SEARCH: 'false',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_FEEDBACK_COMMAND: '1',
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
    CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_MAX_RETRIES: '0',
    DISABLE_AUTO_COMPACT: '1',
    DISABLE_COMPACT: '1',
    CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off',
    DISABLE_ERROR_REPORTING: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
  });
  return env;
}

/** cmd.exe quoting for one argument (cross-spawn's rules), for a `.cmd` launcher. */
function quoteForCmd(arg: string): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  return quoted.replace(/[()%!^"<>&|]/g, '^$&');
}

export function spawnClaude({
  executable,
  model,
  baseUrl,
}: {
  executable: string;
  model: string;
  baseUrl: string;
}): ChildProcessWithoutNullStreams {
  const args = claudeArgs(model);
  const options = {
    cwd: scratchFiles().cwd,
    env: claudeEnv(baseUrl),
    stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  };
  if (IS_WINDOWS && /\.(cmd|bat)$/i.test(executable)) {
    // A `.cmd` launcher (npm's install) only runs through cmd.exe.
    const line = [executable, ...args].map(quoteForCmd).join(' ');
    return spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(executable, args, options);
}

/** Ends `claude` and anything it started. */
export function killTree(child: { pid?: number; exitCode: number | null; signalCode?: NodeJS.Signals | null }): void {
  if (child.exitCode !== null || child.signalCode || child.pid === undefined) {
    return;
  }
  try {
    if (IS_WINDOWS) {
      spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], {
        stdio: 'ignore',
        windowsHide: true,
      }).on('error', () => {});
    } else {
      process.kill(child.pid, 'SIGKILL');
    }
  } catch {
    // Already gone.
  }
}

/** Synchronous tree kill for process exit. */
export function killTreeSync(child: ChildProcessWithoutNullStreams): void {
  if (IS_WINDOWS && child.pid !== undefined) {
    const res = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    if (!res.error && res.status === 0) return;
    child.kill('SIGKILL');
    return;
  }
  child.kill();
}
