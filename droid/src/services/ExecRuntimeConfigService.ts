import { once } from 'lodash-es';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { getFlag } from '@factory/runtime/feature-flags';
import { ShellSearchDialect } from '@factory/utils/shell';

import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';

import type { OutputFormat } from '@factory/droid-sdk-core/protocol/droid';
import type { AutonomyMode } from '@factory/droid-sdk-core/protocol/shared';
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

  private subagentsRemoteExecutionEnabled = false;

  // Recursion depth for subagent spawning (0 = top-level, 1 = first subagent, etc.)
  private depth = 0;

  private worktreeInfo: WorktreeSessionInfo | null = null;

  private appendSystemPrompt: string | null = null;

  private structuredOutputFormat: OutputFormat | null = null;

  private targetAutonomyMode: AutonomyMode | null = null;

  private closesSessionAtInputEnd = false;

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

  setSubagentsRemoteExecutionEnabled(enabled: boolean): void {
    this.subagentsRemoteExecutionEnabled = enabled;
  }

  isSubagentsRemoteExecutionEnabled(): boolean {
    return this.subagentsRemoteExecutionEnabled;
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
   * Autonomy the run adopts when the model exits Spec mode without a
   * permission channel. Held here rather than in `process.env`: credential
   * warmup keys its cache on the environment it captured, so an env write
   * between the bootstrap warmup and the agent loop's join would re-run the
   * provider credential hooks.
   */
  setTargetAutonomyMode(mode: AutonomyMode | null): void {
    this.targetAutonomyMode = mode;
  }

  getTargetAutonomyMode(): AutonomyMode | null {
    return this.targetAutonomyMode;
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
    this.allowedToolIds = null;
    this.allowedToolIdsProvider = null;
    this.skipAllConfirmations = false;
    this.subagentsRemoteExecutionEnabled = false;
    this.depth = 0;
    this.worktreeInfo = null;
    this.appendSystemPrompt = null;
    this.structuredOutputFormat = null;
    this.targetAutonomyMode = null;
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

export function areSearchToolsRolledIntoExecute(): boolean {
  return getFlag(FactoryFeatureFlags.RollSearchIntoExecute);
}

/**
 * Dialect Execute commands run in: PowerShell on native Windows, a POSIX shell
 * everywhere else (WSL reports `linux` and runs bash).
 */
export function getExecuteShellSearchDialect(): ShellSearchDialect {
  return process.platform === 'win32'
    ? ShellSearchDialect.PowerShell
    : ShellSearchDialect.Posix;
}
