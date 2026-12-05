import { once } from 'lodash-es';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { AutonomyLevel } from '@factory/droid-sdk-core/protocol/shared';
import { getFlag } from '@factory/runtime/feature-flags';
import { clampAutonomyLevelToMax } from '@factory/utils/autonomy';
import { ShellSearchDialect } from '@factory/utils/shell';
import { isStreamingPossibleExecuteSearch } from '@factory/utils/toolCallGrouping';

import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';

import type { OutputFormat } from '@factory/droid-sdk-core/protocol/droid';
import type { ClientRequestAttribution } from '@factory/droid-sdk-core/protocol/shared';
import type { WorktreeSessionInfo } from '@factory/runtime/git';

type AllowedToolIdsProvider = () => ReadonlySet<string> | null;

/**
 * ExecRuntimeConfigService holds per-run execution constraints for `droid exec` when
 * routed through the TUI path. These settings are ephemeral and should be set
 * by the CLI wiring prior to running the agent, and reset/ignored afterward.
 */
export class ExecRuntimeConfigService {
  private allowedToolIds: Set<string> | null = null;

  private allowedToolIdsProvider: AllowedToolIdsProvider | null = null;

  private skipAllConfirmations = false;

  // Recursion depth for subagent spawning (0 = top-level, 1 = first subagent, etc.)
  private depth = 0;

  private worktreeInfo: WorktreeSessionInfo | null = null;

  private appendSystemPrompt: string | null = null;

  private structuredOutputFormat: OutputFormat | null = null;

  private closesSessionAtInputEnd = false;

  /** The caller this process is when it is itself an origin; a daemon-spawned worker has none. */
  private originAttribution: ClientRequestAttribution | undefined;

  setOriginAttribution(
    attribution: ClientRequestAttribution | undefined
  ): void {
    this.originAttribution = attribution;
  }

  getOriginAttribution(): ClientRequestAttribution | undefined {
    return this.originAttribution;
  }

  setAllowedToolIds(ids: string[] | null): void {
    this.allowedToolIdsProvider = null;
    this.allowedToolIds = Array.isArray(ids) ? new Set(ids) : null;
  }

  /**
   * Installs a live tool-policy ceiling for exec sessions whose registry may
   * change after startup, such as late MCP discovery.
   */
  setAllowedToolIdsProvider(provider: AllowedToolIdsProvider | null): void {
    this.allowedToolIds = null;
    this.allowedToolIdsProvider = provider;
  }

  getAllowedToolIds(): ReadonlySet<string> | null {
    return this.allowedToolIdsProvider?.() ?? this.allowedToolIds;
  }

  setSkipAllConfirmations(enabled: boolean): void {
    this.skipAllConfirmations = !!enabled;
  }

  getSkipAllConfirmations(): boolean {
    return this.skipAllConfirmations;
  }

  setDepth(depth: number): void {
    this.depth = depth;
  }

  getDepth(): number {
    return this.depth;
  }

  setWorktreeInfo(info: WorktreeSessionInfo | null): void {
    this.worktreeInfo = info;
  }

  getWorktreeInfo(): WorktreeSessionInfo | null {
    return this.worktreeInfo;
  }

  setAppendSystemPrompt(text: string | null): void {
    this.appendSystemPrompt = text;
  }

  getAppendSystemPrompt(): string | null {
    return this.appendSystemPrompt;
  }

  setStructuredOutputFormat(outputFormat: OutputFormat | null): void {
    this.structuredOutputFormat = outputFormat;
  }

  getStructuredOutputFormat(): OutputFormat | null {
    return this.structuredOutputFormat;
  }

  /**
   * Marks a host that keeps the session open across input messages and
   * exits when its input stream closes, without waiting on Script runs.
   */
  setClosesSessionAtInputEnd(enabled: boolean): void {
    this.closesSessionAtInputEnd = enabled;
  }

  getClosesSessionAtInputEnd(): boolean {
    return this.closesSessionAtInputEnd;
  }

  reset(): void {
    this.originAttribution = undefined;
    this.allowedToolIds = null;
    this.allowedToolIdsProvider = null;
    this.skipAllConfirmations = false;
    this.depth = 0;
    this.worktreeInfo = null;
    this.appendSystemPrompt = null;
    this.structuredOutputFormat = null;
    this.closesSessionAtInputEnd = false;
  }
}

const getProcessExecRuntimeConfig = once(() => new ExecRuntimeConfigService());
const execRuntimeConfigDescriptor = createAgentServiceDescriptor({
  name: 'ExecRuntimeConfigService',
  lifecycle: 'agent',
  create: () => new ExecRuntimeConfigService(),
});

export function getExecRuntimeConfig(): ExecRuntimeConfigService {
  return (
    getAgentScopedService(execRuntimeConfigDescriptor) ??
    getProcessExecRuntimeConfig()
  );
}

/**
 * The level confirmations run at for a session whose own level is
 * `sessionLevel`: High while the host bypasses confirmations, and never above
 * the organization's maximum. The bypass and the maximum can both change
 * while a program runs, so a level or mode captured earlier is passed
 * through here when it is used, not when it is captured.
 */
export function resolveAutonomyLevelInForce(
  sessionLevel: AutonomyLevel,
  current: {
    bypassesConfirmations: boolean;
    maxAutonomyLevel: AutonomyLevel | undefined;
  }
): AutonomyLevel {
  return clampAutonomyLevelToMax(
    current.bypassesConfirmations ? AutonomyLevel.High : sessionLevel,
    current.maxAutonomyLevel
  );
}

export function areSearchToolsRolledIntoExecute(): boolean {
  return getFlag(FactoryFeatureFlags.RollSearchIntoExecute);
}

/**
 * Dialect Execute commands run in on a machine of the given Node platform:
 * PowerShell on native Windows, a POSIX shell everywhere else (WSL reports
 * `linux` and runs bash).
 */
export function getShellSearchDialectForPlatform(
  platform: string | undefined
): ShellSearchDialect {
  return platform === 'win32'
    ? ShellSearchDialect.PowerShell
    : ShellSearchDialect.Posix;
}

/** Dialect Execute commands run in on this machine. */
export function getExecuteShellSearchDialect(): ShellSearchDialect {
  return getShellSearchDialectForPlatform(process.platform);
}

/**
 * Whether an Execute call's input is still streaming and may yet become a
 * search the transcript draws as Grep, Glob or LS, so nothing should name it
 * Execute yet: the shared rule, in the shell its session runs commands in
 * (this machine's unless given), under the rollout.
 */
export function isExecuteStreamingPossibleSearch(
  tool: Omit<
    Parameters<typeof isStreamingPossibleExecuteSearch>[0],
    'shellSearchDialect'
  >,
  shellSearchDialect: ShellSearchDialect = getExecuteShellSearchDialect()
): boolean {
  return (
    isStreamingPossibleExecuteSearch({ ...tool, shellSearchDialect }) &&
    areSearchToolsRolledIntoExecute()
  );
}
