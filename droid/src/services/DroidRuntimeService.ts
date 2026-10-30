import { DroidMode, DroidSubMode } from '@factory/common/shared';

import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';

export class DroidRuntimeService {
  // eslint-disable-next-line no-use-before-define
  private static instance: DroidRuntimeService | undefined;

  private droidMode: DroidMode = DroidMode.TerminalUI;

  private droidSubMode: DroidSubMode | null = null;

  static getInstance(): DroidRuntimeService {
    if (!DroidRuntimeService.instance) {
      DroidRuntimeService.instance = new DroidRuntimeService();
    }
    return DroidRuntimeService.instance;
  }

  setDroidMode(mode: DroidMode, subMode?: DroidSubMode | null): void {
    this.droidMode = mode;
    this.droidSubMode = subMode ?? null;
  }

  getDroidMode(): DroidMode {
    return this.droidMode;
  }

  getDroidSubMode(): DroidSubMode | null {
    return this.droidSubMode;
  }

  isNonInteractiveCLIMode(): boolean {
    return this.droidMode === DroidMode.NonInteractiveCLI;
  }

  isInteractiveCLIMode(): boolean {
    return this.droidMode === DroidMode.InteractiveCLI;
  }

  isJsonRpcMode(): boolean {
    return (
      this.droidMode === DroidMode.InteractiveCLI &&
      this.droidSubMode === DroidSubMode.JsonRpc
    );
  }

  /** Returns whether this process executes agent turns instead of hosting the TUI. */
  isAgentProcess(): boolean {
    return this.droidMode !== DroidMode.TerminalUI;
  }
}

const droidRuntimeServiceDescriptor = createAgentServiceDescriptor({
  name: 'DroidRuntimeService',
  lifecycle: 'agent',
  create: () => new DroidRuntimeService(),
});

export function getDroidRuntimeService(): DroidRuntimeService {
  return (
    getAgentScopedService(droidRuntimeServiceDescriptor) ??
    DroidRuntimeService.getInstance()
  );
}
