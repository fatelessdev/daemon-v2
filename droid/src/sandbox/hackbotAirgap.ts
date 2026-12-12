/**
 * Daemon (Hackbot ADR-0003): the `hackbot-airgap` sandbox profile, applied
 * to the session at hand.
 *
 * One `droid daemon` process hosts every session, each in its own agent
 * runtime scope, while `SandboxService` and `general.sandbox` are shared by
 * all of them. This profile is a session setting instead, so a Hackbot run is
 * confined without changing how any other session (ordinary zgx coding) runs:
 *
 * - file tools reach only the session's own folder, or the read-only and
 *   writable roots Hackbot set (writes only in a writable one), never the
 *   deny roots;
 * - the tool allowlist is never open, whatever the caller asked for;
 * - MCP tools are refused;
 * - Execute and the Script worker run under bubblewrap with no network and a
 *   fixed environment, and only on Linux;
 * - a network ask is refused at once instead of waiting on a prompt nobody
 *   answers.
 *
 * The rules themselves are in `hackbotAirgapPolicy.ts`.
 */
import path from 'path';

import shellQuote from 'shell-quote';

import { extractPatchFileEntries } from '@factory/droid-core/tools/utils/apply-patch';
import {
  SandboxOperationType,
  SandboxViolationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { expandTilde } from '@factory/runtime/shell/path-expansion';

import { scrubSecrets } from '@factory/utils/secretScrubber';

import { HookEventName } from '@/hooks/enums';
import {
  airgapPathDenial,
  airgapScopeEnvironment,
  buildAirgapBwrapArgv,
  HACKBOT_AIRGAP_PROFILE,
  resolveHackbotSessionHooks,
} from '@/sandbox/hackbotAirgapPolicy';
import type { SandboxViolation } from '@/sandbox/types';
import { getSessionService } from '@/services/SessionService';

import type { HookCommand } from '@factory/common/cli';

export {
  HACKBOT_AIRGAP_PROFILE,
  resolveAirgapRestrictToolIds,
} from '@/sandbox/hackbotAirgapPolicy';

type SessionProfileSource = {
  getSandboxProfile(): string | undefined;
};

type SessionHookSource = SessionProfileSource & {
  getHbStopHook(): { command: string; timeout?: number } | undefined;
  getHbPreCompactHook?: () => { command: string; timeout?: number } | undefined;
};

export function isHackbotAirgapSession(
  sessionService: SessionProfileSource = getSessionService()
): boolean {
  return sessionService.getSandboxProfile() === HACKBOT_AIRGAP_PROFILE;
}

/**
 * Scrub model-visible tool outputs for normal coding sessions, while preserving
 * raw target tokens/JWTs/cookies/keys inside `hackbot-airgap` sessions where
 * bubblewrap already isolates operator `$HOME` secrets. Telemetry and bug-report
 * scrubbing remain untouched.
 */
export function scrubToolOutputForSession(
  text: string,
  sessionService: SessionProfileSource = getSessionService()
): string {
  if (isHackbotAirgapSession(sessionService)) return text;
  return scrubSecrets(text);
}

/**
 * The settings every session an airgapped run starts takes over, so that no
 * child (Task subagent, workstream agent, a started session or workstream)
 * leaves the airgap; `{}` for any other session.
 */
export function airgapChildSettings(
  sessionService = getSessionService()
) {
  if (!isHackbotAirgapSession(sessionService)) return {};
  const hbPreCompactHook = sessionService.getHbPreCompactHook();
  return {
    sandboxProfile: HACKBOT_AIRGAP_PROFILE,
    hbCapToken: sessionService.getHbCapToken(),
    hbSandbox: sessionService.getHbSandbox(),
    ...(hbPreCompactHook !== undefined && { hbPreCompactHook }),
  };
}

/**
 * The hooks Hackbot set on this session alone (its Stop coverage hook and
 * PreCompact state-brief hook). They come from the run, not from any settings
 * file, so neither the hooks-off setting nor folder trust holds them back;
 * `[]` for any session that isn't airgapped.
 */
export function getHackbotSessionHooks(
  eventName: string,
  sessionService: SessionHookSource = getSessionService()
): HookCommand[] {
  return resolveHackbotSessionHooks(eventName, sessionService);
}

function violation(
  toolName: string,
  operation: SandboxOperationType,
  message: string,
  target?: string
): SandboxViolation {
  return {
    type: SandboxViolationType.Tool,
    toolName,
    operation,
    ...(target !== undefined && { path: target }),
    message: `Sandbox (hackbot-airgap): ${message}`,
    timestamp: Date.now(),
    promptable: false,
  };
}

type Access = SandboxOperationType.Read | SandboxOperationType.Write;
type Target = { path: string; operations: Access[] };

function resolveTarget(raw: string, cwd: string): string {
  const expanded = expandTilde(raw);
  return path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
}

/**
 * The paths a file tool call touches (read with the same input keys as
 * `sandboxPreCheck.ts`), `null` for a tool that touches none, or why the
 * input can't be checked.
 */
function fileToolTargets(
  toolKey: string,
  toolInput: Record<string, unknown>,
  cwd: string
): Target[] | string | null {
  const read: Access[] = [SandboxOperationType.Read];
  const readWrite: Access[] = [
    SandboxOperationType.Read,
    SandboxOperationType.Write,
  ];
  const optionalDir = (key: string): Target[] | string => {
    const value = toolInput[key];
    if (value === undefined || value === '') {
      return [{ path: cwd, operations: read }];
    }
    if (typeof value !== 'string') return `malformed ${key}`;
    return [{ path: resolveTarget(value, cwd), operations: read }];
  };
  const requiredFile = (operations: Access[]): Target[] | string => {
    const value = toolInput.file_path;
    if (typeof value !== 'string' || value === '') return 'malformed file_path';
    return [{ path: resolveTarget(value, cwd), operations }];
  };
  switch (toolKey) {
    case 'Read':
    case 'read-cli':
      return requiredFile(read);
    case 'Create':
    case 'create-cli':
    case 'Edit':
    case 'edit-cli':
      return requiredFile(readWrite);
    case 'LS':
    case 'ls-cli':
      return optionalDir('directory_path');
    case 'Grep':
    case 'grep-search-cli':
    case 'grep_tool_cli':
      return optionalDir('path');
    case 'Glob':
    case 'glob-search-cli':
    case 'glob_tool_cli':
      return optionalDir('folder');
    case 'ApplyPatch':
    case 'apply-patch-cli': {
      const input = toolInput.input;
      if (typeof input !== 'string' || input === '') {
        return 'malformed patch input';
      }
      let entries: ReturnType<typeof extractPatchFileEntries>;
      try {
        entries = extractPatchFileEntries(input, { strict: true });
      } catch (error) {
        return `malformed patch input: ${error instanceof Error ? error.message : 'unparseable'}`;
      }
      if (entries.length === 0) return 'patch input names no file';
      return entries.flatMap((entry) => [
        { path: resolveTarget(entry.filePath, cwd), operations: readWrite },
        ...(entry.moveTo
          ? [{ path: resolveTarget(entry.moveTo, cwd), operations: readWrite }]
          : []),
      ]);
    }
    case 'Task':
    case 'task-cli': {
      const imagePaths = toolInput.image_paths;
      if (imagePaths === undefined) return null;
      if (
        !Array.isArray(imagePaths) ||
        !imagePaths.every(
          (entry): entry is string =>
            typeof entry === 'string' && entry.trim() !== ''
        )
      ) {
        return 'malformed image_paths';
      }
      return imagePaths.map((entry) => ({
        path: resolveTarget(entry.trim(), cwd),
        operations: read,
      }));
    }
    default:
      return null;
  }
}

/**
 * The airgap's refusals for one tool call, or `[]` when the session is not
 * airgapped or the call is allowed. Runs before, and independently of, the
 * process-wide sandbox, which may be off.
 */
export function checkHackbotAirgapViolations(
  toolName: string,
  toolInput: Record<string, unknown>,
  tool: { id?: string; isMcpTool?: boolean } | undefined,
  cwd: string
): SandboxViolation[] {
  if (!isHackbotAirgapSession()) return [];
  const toolKey = tool?.id ?? toolName;
  if (tool?.isMcpTool === true || toolKey.startsWith('mcp_')) {
    return [
      violation(
        toolName,
        SandboxOperationType.Tool,
        `MCP tool ${toolName} is not available to an airgapped run`
      ),
    ];
  }
  const targets = fileToolTargets(toolKey, toolInput, path.resolve(cwd));
  if (targets === null) return [];
  if (typeof targets === 'string') {
    return [
      violation(
        toolName,
        SandboxOperationType.Tool,
        `${toolName} denied; ${targets} cannot be checked`
      ),
    ];
  }
  const violations: SandboxViolation[] = [];
  for (const target of targets) {
    const denial = airgapPathDenial(
      target.path,
      target.operations.includes(SandboxOperationType.Write) ? 'write' : 'read',
      {
        cwd,
        ...getSessionService().getHbSandbox(),
        sessionId: getSessionService().getCurrentSessionId() ?? undefined,
      }
    );
    if (denial) {
      violations.push(
        violation(
          toolName,
          target.operations.includes(SandboxOperationType.Write)
            ? SandboxOperationType.Write
            : SandboxOperationType.Read,
          `${toolName} denied; ${denial}`,
          target.path
        )
      );
    }
  }
  return violations;
}

function requireLinux(what: string): void {
  if (process.platform !== 'linux') {
    throw new Error(
      `hackbot-airgap runs ${what} only under bubblewrap on Linux; this host is ${process.platform}`
    );
  }
}

function currentSessionIdentity(): { id: string | null; title: string | null } {
  const sessionService = getSessionService();
  return {
    id: sessionService.getCurrentSessionId(),
    title: sessionService.getSessionTitle(),
  };
}

/** A shell command line that runs `command` inside the airgap. */
export function wrapAirgapShellCommand(command: string, cwd: string): string {
  requireLinux('commands');
  return shellQuote.quote(
    buildAirgapBwrapArgv({
      cwd,
      command: ['/bin/sh', '-c', command],
      capToken: getSessionService().getHbCapToken(),
      hbSandbox: getSessionService().getHbSandbox(),
      session: currentSessionIdentity(),
    })
  );
}

/** The argv and environment that start the Script worker inside the airgap. */
export function airgapWorkerDescriptor(
  binary: string,
  cwd: string
): { argv: string[]; env: NodeJS.ProcessEnv } {
  requireLinux('Script');
  return {
    argv: buildAirgapBwrapArgv({
      cwd,
      command: [binary],
      capToken: getSessionService().getHbCapToken(),
      hbSandbox: getSessionService().getHbSandbox(),
      extraReadOnly: [binary],
      session: currentSessionIdentity(),
    }),
    env: getSessionService().getHbSandbox()?.cgroupSlice
      ? airgapScopeEnvironment()
      : {},
  };
}
