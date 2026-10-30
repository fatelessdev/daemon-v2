import { logException, logInfo } from '@factory/logging';

import { IdeConnectionStatus } from '@/hooks/enums';
import type {
  IdeContextState,
  IdeFileInfo,
  IdeSelection,
  IdeDiagnostic,
} from '@/hooks/types';
import {
  getAgentWorkingDirectory,
  getAgentRuntimeScope,
} from '@/runtime/agent/AgentRuntimeScope';
import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import { JetBrainsIdeClient } from '@/services/JetBrainsIdeClient';
import { getSettingsService } from '@/services/SettingsService';
import { VSCodeIdeClient } from '@/services/VSCodeIdeClient';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { ideDetector } from '@/utils/ide-detector';
import {
  findMatchingIdeInstance,
  IdeLockFileData,
} from '@/utils/ide-lock-files';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

interface IdeContextSubscriber {
  onActiveFileChange: (file: IdeFileInfo, selection: IdeSelection) => void;
  onOpenFilesChange: (files: IdeFileInfo[]) => void;
  onDiagnosticsChange: (filePath: string, diagnostics: IdeDiagnostic[]) => void;
  onDisconnect?: () => void;
}

class IdeContextManager {
  // eslint-disable-next-line no-use-before-define
  private static instance: IdeContextManager | null = null;

  private ideClient: VSCodeIdeClient | JetBrainsIdeClient | null = null;

  private ideType: 'vscode' | 'jetbrains' | null = null;

  private connectedInstanceInfo: IdeLockFileData | null = null;

  private initialized = false;

  private ideState: IdeContextState = {
    activeFile: null,
    activeFileSelection: null,
    openFiles: [],
    diagnostics: {},
    connectionStatus: IdeConnectionStatus.Disconnected,
  };

  private processHandlersRegistered = false;

  private subscribers: IdeContextSubscriber[] = [];

  // Caches each notification once and fans it out, so embedded agents can
  // read the same state as the TUI without replacing its callbacks or owning
  // its connection.
  private readonly callbacks: IdeContextSubscriber = {
    onActiveFileChange: (file, selection) => {
      this.ideState = {
        ...this.ideState,
        activeFile: file,
        activeFileSelection: selection,
      };
      for (const subscriber of this.subscribers) {
        subscriber.onActiveFileChange(file, selection);
      }
    },
    onOpenFilesChange: (files) => {
      this.ideState = { ...this.ideState, openFiles: files };
      for (const subscriber of this.subscribers) {
        subscriber.onOpenFilesChange(files);
      }
    },
    onDiagnosticsChange: (filePath, diagnostics) => {
      this.ideState = {
        ...this.ideState,
        diagnostics: {
          ...this.ideState.diagnostics,
          [filePath]: diagnostics,
        },
      };
      for (const subscriber of this.subscribers) {
        subscriber.onDiagnosticsChange(filePath, diagnostics);
      }
    },
    onDisconnect: () => {
      for (const subscriber of this.subscribers) {
        subscriber.onDisconnect?.();
      }
    },
  };

  private pendingInitialize: Promise<
    VSCodeIdeClient | JetBrainsIdeClient | undefined
  > | null = null;

  // eslint-disable-next-line no-useless-constructor, no-empty-function
  private constructor() {}

  public static getInstance(): IdeContextManager {
    if (!IdeContextManager.instance) {
      IdeContextManager.instance = new IdeContextManager();
    }
    return IdeContextManager.instance;
  }

  async initialize(
    callbacks: IdeContextSubscriber
  ): Promise<VSCodeIdeClient | JetBrainsIdeClient | undefined> {
    if (this.initialized) {
      return this.ideClient || undefined;
    }
    // A caller can arrive while the first connect is still in flight, e.g. a
    // render that React discarded and replayed. Joining that attempt keeps a
    // single IDE session per process.
    if (this.pendingInitialize) {
      this.subscribers.push(callbacks);
      // The IDE sends its snapshot while the connect is pending, so a caller
      // joining now would otherwise see nothing until the next IDE event.
      queueMicrotask(() => this.replayIdeState(callbacks));
      return this.pendingInitialize;
    }
    this.subscribers = [callbacks];
    this.pendingInitialize = this.connectForInitialize().finally(() => {
      this.pendingInitialize = null;
    });
    return this.pendingInitialize;
  }

  private replayIdeState(subscriber: IdeContextSubscriber): void {
    const { activeFile, activeFileSelection, openFiles, diagnostics } =
      this.ideState;
    if (activeFile && activeFileSelection) {
      subscriber.onActiveFileChange(activeFile, activeFileSelection);
    }
    if (openFiles.length > 0) subscriber.onOpenFilesChange(openFiles);
    for (const [filePath, fileDiagnostics] of Object.entries(diagnostics)) {
      subscriber.onDiagnosticsChange(filePath, fileDiagnostics);
    }
  }

  private async connectForInitialize(): Promise<
    VSCodeIdeClient | JetBrainsIdeClient | undefined
  > {
    // Priority 1: Check for VSCode MCP port from environment variable
    if (process.env.FACTORY_VSCODE_MCP_PORT) {
      const port = parseInt(process.env.FACTORY_VSCODE_MCP_PORT, 10);
      const client = await this.connectToPort(port);
      if (client) {
        return client;
      }
    }

    // Priority 2: Check for JetBrains
    if (process.env.FACTORY_JETBRAINS_MCP_PORT) {
      try {
        const client = new JetBrainsIdeClient({
          onActiveFileChange: this.callbacks.onActiveFileChange,
          onOpenFilesChange: this.callbacks.onOpenFilesChange,
          onDiagnosticsChange: this.callbacks.onDiagnosticsChange,
        });

        await client.connect();
        this.ideClient = client;
        this.ideState = {
          ...this.ideState,
          connectionStatus: IdeConnectionStatus.Connected,
        };
        this.ideType = 'jetbrains';
        this.initialized = true;
        logInfo('[IDE Context] Connected to JetBrains IDE');

        this.setupProcessHandlers();
        return client;
      } catch (error) {
        logException(error, 'Failed to initialize JetBrains MCP client');
      }
    }

    // Priority 3: Auto-connect from lock files
    // If running inside VS Code terminal, auto-connect regardless of settings
    // If outside VS Code terminal, check ideAutoConnect setting
    const isInIdeTerminal = ideDetector.isRunningInSupportedIde();
    const ideAutoConnect = getSettingsService().getIdeAutoConnect();

    if (isInIdeTerminal || ideAutoConnect) {
      const cwd = getAgentWorkingDirectory();
      // Get preferred IDE name if running inside an IDE terminal
      const preferredIdeName = isInIdeTerminal
        ? ideDetector.detectIde().displayName
        : undefined;

      const matchingInstance = await findMatchingIdeInstance(
        cwd,
        preferredIdeName
      );

      if (matchingInstance) {
        logInfo('[IDE Context] Found matching IDE instance from lock file', {
          clientType: matchingInstance.ideName,
          port: matchingInstance.port,
          paths: matchingInstance.workspaceFolders,
        });

        const client = await this.connectToPort(
          matchingInstance.port,
          matchingInstance
        );
        if (client) {
          return client;
        }
      }
    }

    this.initialized = true;
    return undefined;
  }

  /**
   * Connect to a VS Code MCP server on the specified port.
   * Can be called manually from /ide command or automatically during initialization.
   */
  async connectToPort(
    port: number,
    instanceInfo?: IdeLockFileData
  ): Promise<VSCodeIdeClient | undefined> {
    // Disconnect existing client if connected
    if (this.ideClient) {
      await this.cleanup();
    }

    try {
      const client = new VSCodeIdeClient({
        onActiveFileChange: this.callbacks.onActiveFileChange,
        onOpenFilesChange: this.callbacks.onOpenFilesChange,
        onDiagnosticsChange: this.callbacks.onDiagnosticsChange,
        onDisconnect: () => {
          // Clear the stale client reference so subsequent tool calls
          // don't reuse a dead MCP connection (FAC-18854). We keep the
          // instance info cleared alongside it.
          this.handleClientDisconnect();
          this.callbacks.onDisconnect?.();
        },
      });

      await client.connect(port);
      this.ideClient = client;
      this.ideState = {
        ...this.ideState,
        connectionStatus: IdeConnectionStatus.Connected,
      };
      this.ideType = 'vscode';
      this.connectedInstanceInfo = instanceInfo || null;
      this.initialized = true;

      const ideName = instanceInfo?.ideName || 'VS Code';
      logInfo('[IDE Context] Connected to IDE', {
        clientType: ideName,
        port,
      });

      this.setupProcessHandlers();
      return client;
    } catch (error) {
      logException(error, 'Failed to connect to VS Code MCP', {
        port,
      });
      return undefined;
    }
  }

  private setupProcessHandlers(): void {
    if (this.processHandlersRegistered) return;
    this.processHandlersRegistered = true;

    const shutdownCoordinator = getShutdownCoordinator();
    shutdownCoordinator.registerHook(
      'ide-context',
      async () => {
        await this.cleanup();
      },
      { priority: SHUTDOWN_HOOK_PRIORITY.IdeContext }
    );
  }

  async cleanup(): Promise<void> {
    if (this.ideClient) {
      try {
        await this.ideClient.disconnect();
      } catch (error) {
        logException(error, 'Error disconnecting MCP client');
      }
      this.ideClient = null;
    }
    this.clearIdeState();
    this.connectedInstanceInfo = null;
    this.initialized = false;
  }

  /**
   * Clear the stale IDE client reference after an unexpected disconnect
   * (heartbeat timeout, transport close, client error). This is intentionally
   * synchronous and does not call `disconnect()` on the client because the
   * underlying MCP transport is already gone. Keeping a stale, non-null
   * reference causes every subsequent `callTool` to throw "MCP client not
   * connected" (FAC-18854).
   */
  private handleClientDisconnect(): void {
    this.ideClient = null;
    this.clearIdeState();
    this.connectedInstanceInfo = null;
    // Allow re-initialization (e.g. from /ide reconnect) to take effect.
    this.initialized = false;
  }

  private clearIdeState(): void {
    this.ideState = {
      activeFile: null,
      activeFileSelection: null,
      openFiles: [],
      diagnostics: {},
      connectionStatus: IdeConnectionStatus.Disconnected,
    };
  }

  getIdeState(): IdeContextState {
    return this.ideState;
  }

  getIdeClient(): VSCodeIdeClient | JetBrainsIdeClient | null {
    return this.ideClient;
  }

  getIdeType(): 'vscode' | 'jetbrains' | null {
    return this.ideType;
  }

  getConnectedInstanceInfo(): IdeLockFileData | null {
    return this.connectedInstanceInfo;
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  // Reset the singleton (useful for testing)
  static reset(): void {
    IdeContextManager.instance = null;
  }
}

export { IdeContextManager };

export function getAgentIdeClient():
  | VSCodeIdeClient
  | JetBrainsIdeClient
  | null {
  const scope = getAgentRuntimeScope();
  if (
    scope &&
    (!scope.useSharedIdeContext || scope.cwd !== getOwnedProcessHost().cwd())
  ) {
    return null;
  }
  return IdeContextManager.getInstance().getIdeClient();
}

export function getAgentIdeState(): IdeContextState | undefined {
  // Apply the same primary-session and workspace boundary as IDE tool access.
  // JetBrains retains its client reference after the transport closes.
  if (!getAgentIdeClient()?.isConnected()) return undefined;
  return IdeContextManager.getInstance().getIdeState();
}
