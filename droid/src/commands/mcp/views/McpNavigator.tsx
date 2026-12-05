import { isDeepStrictEqual } from 'node:util';

import { Box, Text } from 'ink';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import shellQuote from 'shell-quote';

import { type McpPolicy, RegistryServer } from '@factory/common/settings';
import { DroidEvent } from '@factory/daemon-sdk';
import {
  McpAuthOutcome,
  type McpToolInfo,
} from '@factory/droid-sdk-core/protocol/droid';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException } from '@factory/logging';
import { FetchError } from '@factory/logging/errors';
import { McpSettingsManager, SettingsManager } from '@factory/runtime/settings';
import { connectorRateLimitWaitSeconds } from '@factory/utils/connectors';
import {
  formatMcpAuthCompletionMessage,
  getMcpAuthPendingFromServerStatus,
  normalizeServerName,
} from '@factory/utils/mcp';

import { getConnectorAppBaseUrl, getConnectorBackendScope } from '@/api/config';
import {
  isCliHostedActionAvailable,
  rejectUnsupportedCliHostedAction,
} from '@/commands/deploymentAvailability';
import {
  getRegistryServers,
  subscribeRegistryServers,
} from '@/commands/mcp/registry/servers';
import { AddServerView } from '@/commands/mcp/views/AddServerView';
import {
  McpLoadState,
  ServerAction,
  ServerListEntryKind,
  ToolAction,
  ViewType,
} from '@/commands/mcp/views/enums';
import { RegistryDetailView } from '@/commands/mcp/views/RegistryDetailView';
import { RegistryListView } from '@/commands/mcp/views/RegistryListView';
import { ServerDetailView } from '@/commands/mcp/views/ServerDetailView';
import { ServerListView } from '@/commands/mcp/views/ServerListView';
import { ToolDetailView } from '@/commands/mcp/views/ToolDetailView';
import { ToolsListView } from '@/commands/mcp/views/ToolsListView';
import { ToolsOverviewView } from '@/commands/mcp/views/ToolsOverviewView';
import type {
  ServerListEntry,
  ServerWithStatus,
  ViewStackItem,
} from '@/commands/mcp/views/types';
import {
  buildServerListEntries,
  buildServerListFromDaemon,
  getAddTakenServerNames,
} from '@/commands/mcp/views/utils';
import { COLORS } from '@/components/chat/themedColors';
import { KeypressLayer } from '@/contexts/enums';
import { getRuntimeAuthConfig } from '@/environment';
import { MessageType } from '@/hooks/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { getI18n } from '@/i18n';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import type { McpAuthRequiredInfo } from '@/services/mcp/types';
import { fetchConnectorList } from '@/tools/executors/client/connectors/client';
import { persistConnectedConnectorsCount } from '@/tools/executors/client/connectors/connected-count';
import { makeHyperlink } from '@/utils/hyperlinks';
import { openBrowser } from '@/utils/openBrowser';
import { sanitizeInlineText } from '@/utils/sanitizeInlineText';

import type { ConnectorListItem } from '@factory/common/api/connectors';

const CONNECTORS_REFRESH_INTERVAL_MS = 10_000;

interface McpNavigatorProps {
  sessionId: string;
  mcpAuthPending?: McpAuthRequiredInfo | null;
  paneHeight?: number;
  isAgentRunning?: boolean;
  onExit: () => void;
  addEphemeralSystemMessage: (
    content: string,
    options?: {
      messageType?: MessageType;
      visibility?: MessageVisibility;
    }
  ) => void;
}

export function McpNavigator({
  sessionId,
  mcpAuthPending,
  paneHeight,
  isAgentRunning,
  onExit,
  addEphemeralSystemMessage,
}: McpNavigatorProps) {
  const { t } = useTranslation();
  const hostedSettingsAvailable =
    isCliHostedActionAvailable(getRuntimeAuthConfig);

  // Reserved-pane preemption unmounts this view without calling onExit.
  useEffect(
    () => () => {
      if (!hostedSettingsAvailable) return;
      void getTuiDaemonAdapter()
        .refreshConnectorToolCatalog()
        .catch((error) => {
          logException(
            error,
            'Failed to refresh connector tool catalog after settings'
          );
        });
    },
    [sessionId, hostedSettingsAvailable]
  );

  const agentBusy = isAgentRunning ?? false;
  const busyNotice = agentBusy ? (
    <Box paddingX={1}>
      <Text color={COLORS.text.muted}>
        {t('common:mcpViews.navigator.appliesNextTurnNotice')}
      </Text>
    </Box>
  ) : null;
  const [viewStack, setViewStack] = useState<ViewStackItem[]>([
    { type: ViewType.ServerList },
  ]);
  const [actionInProgress, setActionInProgress] = useState(false);
  const [authInProgress, setAuthInProgress] = useState(false);
  const [authServerName, setAuthServerName] = useState<string | null>(null);
  const [localAuthPending, setLocalAuthPending] =
    useState<McpAuthRequiredInfo | null>(null);
  const [reloadingServers, setReloadingServers] = useState<Set<string>>(
    new Set()
  );
  const [postAuthConnectingServers, setPostAuthConnectingServers] = useState<
    Set<string>
  >(new Set());
  const [registryError, setRegistryError] = useState<string | undefined>();
  // A registry detail shows the entry the catalog lists now, not the one it
  // listed when the detail opened.
  const registryServers = useSyncExternalStore(
    subscribeRegistryServers,
    getRegistryServers
  );
  const [mcpPolicy, setMcpPolicy] = useState<McpPolicy | undefined>();

  const [servers, setServers] = useState<ServerWithStatus[]>([]);
  const [tools, setTools] = useState<McpToolInfo[]>([]);
  const [mcpLoadState, setMcpLoadState] = useState(McpLoadState.Loading);
  const mcpRequestIdRef = useRef(0);
  // Connectors mode follows deployment availability, not data readiness, so the screen
  // doesn't open as MCP-only and flash to Connectors once the list loads.
  // `undefined` means one thing only: connectors are disabled for this org.
  const [connectors, setConnectors] = useState<ConnectorListItem[] | undefined>(
    () => (hostedSettingsAvailable ? [] : undefined)
  );
  const [connectorsUpdating, setConnectorsUpdating] = useState(false);
  const [connectorsLastUpdated, setConnectorsLastUpdated] = useState<Date>();
  const [connectorsUpdateFailed, setConnectorsUpdateFailed] = useState(false);
  const [connectorsRateLimitedUntil, setConnectorsRateLimitedUntil] =
    useState<Date>();
  const refreshConnectorsRef = useRef<(() => Promise<void>) | undefined>(
    undefined
  );
  const pollConnectorsRef = useRef<(() => void) | undefined>(undefined);
  const lastOpenedAuthKeyRef = useRef<string | null>(null);
  const authAttemptIdRef = useRef(0);
  const postAuthConnectingTimersRef = useRef<Map<string, NodeJS.Timeout>>(
    new Map()
  );

  const currentView = viewStack[viewStack.length - 1];
  const serverListEntries = useMemo(
    () => buildServerListEntries({ connectors, servers }),
    [connectors, servers]
  );
  const currentServerName = currentView.data?.serverName;
  const activeAuthPending =
    authInProgress && authServerName && currentServerName === authServerName
      ? mcpAuthPending &&
        authServerName === mcpAuthPending.serverName &&
        currentServerName === mcpAuthPending.serverName
        ? mcpAuthPending
        : localAuthPending
      : null;

  const loadData = useCallback(async (): Promise<ServerWithStatus[]> => {
    const requestId = ++mcpRequestIdRef.current;
    setMcpLoadState(McpLoadState.Loading);
    try {
      const adapter = getTuiDaemonAdapter();
      const [serversResult, toolsResult] = await Promise.all([
        adapter.listMcpServers(sessionId),
        adapter.listMcpTools(sessionId),
      ]);
      const serverList = buildServerListFromDaemon(
        serversResult.servers,
        toolsResult.tools
      );
      // Action callers still need their result, even if a refresh owns the UI.
      if (requestId !== mcpRequestIdRef.current) return serverList;

      setTools(toolsResult.tools);
      setServers(serverList);
      setMcpLoadState(McpLoadState.Ready);

      // Only clear servers that are no longer connecting
      setReloadingServers((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        for (const name of prev) {
          const server = serverList.find((s) => s.name === name);
          if (
            !server ||
            server.isConnected ||
            server.isDisabled ||
            server.error
          ) {
            next.delete(name);
          }
        }
        return next;
      });
      setPostAuthConnectingServers((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        for (const name of prev) {
          const server = serverList.find((s) => s.name === name);
          if (
            !server ||
            server.isConnected ||
            server.isDisabled ||
            server.error
          ) {
            next.delete(name);
            const timer = postAuthConnectingTimersRef.current.get(name);
            if (timer) {
              clearTimeout(timer);
              postAuthConnectingTimersRef.current.delete(name);
            }
          }
        }
        return next;
      });
      return serverList;
    } catch (error) {
      if (requestId !== mcpRequestIdRef.current) return [];
      setMcpLoadState(McpLoadState.Error);
      logException(error, 'Failed to load MCP servers and tools');
      return [];
    }
  }, [sessionId]);

  useEffect(() => {
    setServers([]);
    setTools([]);
    void loadData();
    return () => {
      mcpRequestIdRef.current += 1;
    };
  }, [loadData]);

  // Fetch once on open. Browse and manual refresh poll until settings change.
  useEffect(() => {
    if (!hostedSettingsAvailable) return;

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let requestPending = false;
    let polling = false;
    let pollingGeneration = 0;
    let currentConfig: ConnectorListItem[] | undefined;
    // While a 429 window is open, polls and manual refreshes wait it out
    // instead of spending more of the quota that is being waited on.
    let rateLimitedUntil = 0;
    const scheduleRefresh = (refresh: () => Promise<void>) => {
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          void refresh();
        },
        Math.max(CONNECTORS_REFRESH_INTERVAL_MS, rateLimitedUntil - Date.now())
      );
    };
    const refreshConnectors = async () => {
      if (requestPending || controller.signal.aborted) return;
      clearTimeout(timer);
      if (Date.now() < rateLimitedUntil) {
        if (polling) scheduleRefresh(refreshConnectors);
        return;
      }
      requestPending = true;
      const requestGeneration = pollingGeneration;
      setConnectorsUpdating(true);
      setConnectorsUpdateFailed(false);
      setConnectorsRateLimitedUntil(undefined);
      try {
        const connectorScope = getConnectorBackendScope();
        const list = await fetchConnectorList({ signal: controller.signal });
        if (controller.signal.aborted) return;
        const config = [...list].sort((a, b) => a.slug.localeCompare(b.slug));
        if (
          currentConfig !== undefined &&
          !isDeepStrictEqual(currentConfig, config) &&
          requestGeneration === pollingGeneration
        ) {
          polling = false;
        }
        currentConfig = config;
        const connected = list.filter((connector) => connector.isConnected);
        setConnectors(connected);
        persistConnectedConnectorsCount(connected.length, connectorScope);
        setConnectorsLastUpdated(new Date());
      } catch (error) {
        if (controller.signal.aborted) return;
        setConnectorsUpdateFailed(true);
        if (error instanceof FetchError && error.response.status === 429) {
          const waitSeconds = connectorRateLimitWaitSeconds(
            error.response.headers.get('retry-after')
          );
          rateLimitedUntil = Date.now() + waitSeconds * 1000;
          setConnectorsRateLimitedUntil(new Date(rateLimitedUntil));
          return;
        }
        logException(
          error,
          'Failed to load connectors for the /connectors screen'
        );
      } finally {
        requestPending = false;
        if (!controller.signal.aborted) {
          setConnectorsUpdating(false);
          if (polling) {
            // Schedule after settlement so slow requests never overlap.
            scheduleRefresh(refreshConnectors);
          }
        }
      }
    };
    refreshConnectorsRef.current = async () => {
      if (requestPending || controller.signal.aborted) return;
      polling = true;
      await refreshConnectors();
    };
    pollConnectorsRef.current = () => {
      polling = true;
      // An older request must not stop a newly requested browse cycle.
      pollingGeneration += 1;
      if (!requestPending) scheduleRefresh(refreshConnectors);
    };
    void refreshConnectors();

    return () => {
      refreshConnectorsRef.current = undefined;
      pollConnectorsRef.current = undefined;
      controller.abort();
      clearTimeout(timer);
    };
  }, [hostedSettingsAvailable]);

  // Load MCP policy from settings
  useEffect(() => {
    void McpSettingsManager.getInstance()
      .getMcpPolicy()
      .then(setMcpPolicy)
      .catch(() => {});
  }, []);

  // Listen for MCP status changes from the session's daemon, which is
  // another machine's for a remote droid.
  useEffect(() => {
    const events = getTuiDaemonAdapter().getControllerEvents();
    const handleStatusChanged = (
      _machineId: string,
      params: { sessionId: string }
    ) => {
      if (params.sessionId === sessionId) {
        void loadData();
      }
    };
    events.on(DroidEvent.McpStatusChanged, handleStatusChanged);
    return () => {
      events.off(DroidEvent.McpStatusChanged, handleStatusChanged);
    };
  }, [sessionId, loadData]);

  useEffect(() => {
    const events = getTuiDaemonAdapter().getControllerEvents();
    const handleAuthCompleted = (
      _machineId: string,
      params: {
        sessionId: string;
        serverName: string;
        outcome: McpAuthOutcome;
        message: string;
      }
    ) => {
      if (params.sessionId !== sessionId) {
        return;
      }
      if (!authInProgress || !authServerName) {
        return;
      }
      if (params.serverName !== authServerName) {
        return;
      }

      authAttemptIdRef.current += 1;
      setAuthInProgress(false);
      setAuthServerName(null);
      setLocalAuthPending(null);

      if (params.outcome === McpAuthOutcome.Success) {
        setPostAuthConnectingServers((prev) =>
          new Set(prev).add(params.serverName)
        );
        const existingTimer = postAuthConnectingTimersRef.current.get(
          params.serverName
        );
        if (existingTimer) {
          clearTimeout(existingTimer);
        }
        postAuthConnectingTimersRef.current.set(
          params.serverName,
          setTimeout(() => {
            setPostAuthConnectingServers((prev) => {
              const next = new Set(prev);
              next.delete(params.serverName);
              return next;
            });
            postAuthConnectingTimersRef.current.delete(params.serverName);
          }, 5000)
        );
        addEphemeralSystemMessage(
          getI18n().t('common:mcpAuth.authSuccessful', {
            serverName: params.serverName,
          }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        return;
      }

      const key =
        params.outcome === McpAuthOutcome.Cancelled
          ? 'common:mcpAuth.authCancelled'
          : 'common:mcpAuth.authFailed';
      const baseMessage = getI18n().t(key, {
        serverName: params.serverName,
      });
      const genericMessage =
        params.outcome === McpAuthOutcome.Cancelled
          ? getI18n().t('common:mcpAuth.authCancelledGeneric')
          : getI18n().t('common:mcpAuth.authFailedDefault');
      const content = formatMcpAuthCompletionMessage({
        outcome: params.outcome,
        detail: params.message,
        baseMessage,
        genericMessage,
      });
      setPostAuthConnectingServers((prev) => {
        const next = new Set(prev);
        next.delete(params.serverName);
        return next;
      });
      addEphemeralSystemMessage(content, {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      });
    };
    events.on(DroidEvent.McpAuthCompleted, handleAuthCompleted);
    return () => {
      events.off(DroidEvent.McpAuthCompleted, handleAuthCompleted);
    };
  }, [
    sessionId,
    authInProgress,
    authServerName,
    addEphemeralSystemMessage,
    loadData,
  ]);

  useEffect(
    () => () => {
      for (const timer of postAuthConnectingTimersRef.current.values()) {
        clearTimeout(timer);
      }
      postAuthConnectingTimersRef.current.clear();
    },
    []
  );

  useEffect(() => {
    if (
      !authInProgress ||
      !authServerName ||
      currentServerName === authServerName
    ) {
      return;
    }

    void getTuiDaemonAdapter()
      .cancelMcpAuth(sessionId, authServerName)
      .catch(() => {});

    authAttemptIdRef.current += 1;
    setAuthInProgress(false);
    setAuthServerName(null);
    setLocalAuthPending(null);
  }, [authInProgress, authServerName, currentServerName, sessionId]);

  useEffect(() => {
    if (!localAuthPending) {
      return;
    }

    const authKey = `${localAuthPending.serverName}:${localAuthPending.state}`;
    if (lastOpenedAuthKeyRef.current === authKey) {
      return;
    }
    lastOpenedAuthKeyRef.current = authKey;

    void getTuiDaemonAdapter()
      .openMcpAuthorization(sessionId, localAuthPending)
      .then((opened) => {
        if (!opened) {
          addEphemeralSystemMessage(
            getI18n().t('commands:login.browserNotOpened'),
            {
              messageType: MessageType.SystemNotification,
              visibility: MessageVisibility.UserOnly,
            }
          );
        }
      });
  }, [localAuthPending, addEphemeralSystemMessage, sessionId]);

  useEffect(() => {
    if (
      !authInProgress ||
      !authServerName ||
      activeAuthPending ||
      currentServerName !== authServerName
    ) {
      return;
    }

    const attemptId = authAttemptIdRef.current;
    const timeout = setTimeout(() => {
      void (async () => {
        if (authAttemptIdRef.current !== attemptId) {
          return;
        }

        const adapter = getTuiDaemonAdapter();
        const serversResult = await adapter.listMcpServers(sessionId);
        if (authAttemptIdRef.current !== attemptId) {
          return;
        }
        const fallbackServer = serversResult.servers.find(
          (server) => server.name === authServerName
        );
        const fallbackPending = getMcpAuthPendingFromServerStatus(
          fallbackServer,
          authServerName
        );

        if (fallbackPending) {
          setLocalAuthPending(fallbackPending);
          void loadData();
          return;
        }

        authAttemptIdRef.current += 1;
        setAuthInProgress(false);
        setAuthServerName(null);
        setLocalAuthPending(null);
        await adapter.cancelMcpAuth(sessionId, authServerName).catch(() => {});
        addEphemeralSystemMessage(
          getI18n().t('common:mcpAuth.authDidNotStart', {
            serverName: authServerName,
          }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
      })().catch((error) => {
        logException(error, 'Failed MCP auth fallback recovery');
        authAttemptIdRef.current += 1;
        setAuthInProgress(false);
        setAuthServerName(null);
        setLocalAuthPending(null);
      });
    }, 3000);

    return () => {
      clearTimeout(timeout);
    };
  }, [
    activeAuthPending,
    addEphemeralSystemMessage,
    authInProgress,
    authServerName,
    currentServerName,
    loadData,
    sessionId,
  ]);

  // Views own their selection state via useMenuListSelection, so pushing a
  // view mounts it with fresh selection (anchor / first selectable row) and
  // popping discards it — no navigator-level reset plumbing.
  const pushView = useCallback((view: ViewStackItem) => {
    setViewStack((stack) => [...stack, view]);
  }, []);

  const popView = useCallback(() => {
    setViewStack((stack) => {
      if (stack.length <= 1) {
        return stack;
      }
      return stack.slice(0, -1);
    });
  }, []);

  const openConnectorsSettings = useCallback(async () => {
    if (
      rejectUnsupportedCliHostedAction(
        getRuntimeAuthConfig,
        addEphemeralSystemMessage
      )
    )
      return;
    const url = `${getConnectorAppBaseUrl()}/settings/connectors`;
    const opened = await openBrowser(url);
    addEphemeralSystemMessage(
      opened
        ? getI18n().t('common:mcpViews.navigator.openedConnectorsSettings', {
            url,
          })
        : getI18n().t(
            'common:mcpViews.navigator.openConnectorsSettingsFailed',
            {
              url,
            }
          ),
      {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      }
    );
  }, [addEphemeralSystemMessage]);

  const handleToggleEnabled = useCallback(
    async (serverName: string, isDisabled: boolean) => {
      if (actionInProgress) return;
      setActionInProgress(true);

      if (isDisabled) {
        setReloadingServers((prev) => new Set(prev).add(serverName));
      }

      try {
        const adapter = getTuiDaemonAdapter();
        await adapter.toggleMcpServer(sessionId, serverName, isDisabled);
        addEphemeralSystemMessage(
          t(
            isDisabled
              ? 'common:mcpViews.navigator.toggledServerEnabled'
              : 'common:mcpViews.navigator.toggledServerDisabled',
            { name: serverName }
          ),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        void loadData();
      } catch (error) {
        addEphemeralSystemMessage(
          t('common:mcpViews.navigator.failedToggleServer', {
            action: isDisabled
              ? t('common:mcpViews.serverActions.enable').toLowerCase()
              : t('common:mcpViews.serverActions.disable').toLowerCase(),
            error:
              error instanceof Error
                ? error.message
                : t('common:mcpViews.navigator.unknownError'),
          }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        logException(
          error,
          isDisabled ? 'Failed to enable server' : 'Failed to disable server'
        );
        if (isDisabled) {
          setReloadingServers((prev) => {
            const next = new Set(prev);
            next.delete(serverName);
            return next;
          });
        }
      } finally {
        setActionInProgress(false);
      }
    },
    [actionInProgress, sessionId, addEphemeralSystemMessage, loadData]
  );

  const handleRemove = useCallback(
    async (serverName: string) => {
      if (actionInProgress) return;
      setActionInProgress(true);

      try {
        const adapter = getTuiDaemonAdapter();
        const result = await adapter.removeMcpServer(sessionId, serverName);

        if (result.success) {
          addEphemeralSystemMessage(
            getI18n().t('commands:slashMessages.removedMcpServer', {
              name: serverName,
            }),
            {
              messageType: MessageType.SystemNotification,
              visibility: MessageVisibility.UserOnly,
            }
          );
          await loadData();
          popView();
        } else {
          addEphemeralSystemMessage(
            t('common:mcpViews.navigator.failedRemoveServer', {
              error: t('common:mcpViews.navigator.unknownError'),
            }),
            {
              messageType: MessageType.SystemNotification,
              visibility: MessageVisibility.UserOnly,
            }
          );
        }
      } catch (error) {
        addEphemeralSystemMessage(
          t('common:mcpViews.navigator.failedRemoveServer', {
            error:
              error instanceof Error
                ? error.message
                : t('common:mcpViews.navigator.unknownError'),
          }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        logException(error, 'Failed to remove server', {});
      } finally {
        setActionInProgress(false);
      }
    },
    [actionInProgress, sessionId, addEphemeralSystemMessage, popView, loadData]
  );

  const handleRetry = useCallback(
    async (serverName: string) => {
      if (actionInProgress) return;
      setActionInProgress(true);

      setReloadingServers((prev) => new Set(prev).add(serverName));

      try {
        // Retry by disabling then re-enabling the server.
        // The disable may fail if the server is already in a failed/disconnected state,
        // but we still attempt enable regardless.
        const adapter = getTuiDaemonAdapter();
        await adapter
          .toggleMcpServer(sessionId, serverName, false)
          .catch(() => {});
        await adapter.toggleMcpServer(sessionId, serverName, true);
        void loadData();
      } catch (error) {
        setReloadingServers((prev) => {
          const next = new Set(prev);
          next.delete(serverName);
          return next;
        });
        addEphemeralSystemMessage(
          t('common:mcpViews.navigator.failedRetryOperation', {
            error:
              error instanceof Error
                ? error.message
                : t('common:mcpViews.navigator.unknownError'),
          }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        logException(error, 'Failed to retry server');
      } finally {
        setActionInProgress(false);
      }
    },
    [actionInProgress, sessionId, addEphemeralSystemMessage, loadData]
  );

  const handleAuthenticate = useCallback(
    async (serverName: string) => {
      if (actionInProgress || authInProgress) return;
      setAuthInProgress(true);
      setAuthServerName(serverName);
      setLocalAuthPending(null);
      authAttemptIdRef.current += 1;
      const attemptId = authAttemptIdRef.current;

      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.authenticatingWith', {
          name: serverName,
        }),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );

      const adapter = getTuiDaemonAdapter();
      void adapter
        .authenticateMcpServer(sessionId, serverName)
        .catch((error) => {
          if (authAttemptIdRef.current !== attemptId) {
            return;
          }
          setAuthInProgress(false);
          setAuthServerName(null);
          setLocalAuthPending(null);
          addEphemeralSystemMessage(
            t('common:mcpViews.navigator.failedAuthenticateServer', {
              error:
                error instanceof Error
                  ? error.message
                  : t('common:mcpViews.navigator.unknownError'),
            }),
            {
              messageType: MessageType.SystemNotification,
              visibility: MessageVisibility.UserOnly,
            }
          );
          logException(error, 'Failed to authenticate server');
        });
    },
    [actionInProgress, authInProgress, sessionId, addEphemeralSystemMessage]
  );

  const handleClearAuth = useCallback(
    async (serverName: string) => {
      if (actionInProgress || authInProgress) return;
      setActionInProgress(true);

      try {
        const adapter = getTuiDaemonAdapter();
        const result = await adapter.clearMcpAuth(sessionId, serverName);

        if (result.success) {
          addEphemeralSystemMessage(
            getI18n().t('commands:slashMessages.clearedMcpAuth', {
              name: serverName,
            }),
            {
              messageType: MessageType.SystemNotification,
              visibility: MessageVisibility.UserOnly,
            }
          );
          onExit();
        } else {
          addEphemeralSystemMessage(
            t('common:mcpViews.navigator.failedClearAuth', {
              error: t('common:mcpViews.navigator.unknownError'),
            }),
            {
              messageType: MessageType.SystemNotification,
              visibility: MessageVisibility.UserOnly,
            }
          );
        }
      } catch (error) {
        addEphemeralSystemMessage(
          t('common:mcpViews.navigator.failedClearAuth', {
            error:
              error instanceof Error
                ? error.message
                : t('common:mcpViews.navigator.unknownError'),
          }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        logException(error, 'Failed to clear authentication');
      } finally {
        setActionInProgress(false);
      }
    },
    [
      actionInProgress,
      authInProgress,
      sessionId,
      addEphemeralSystemMessage,
      onExit,
    ]
  );

  const handleAddServer = useCallback(
    async (
      name: string,
      type: 'stdio' | 'http' | 'sse',
      urlOrCommand: string,
      headers?: Record<string, string>,
      oauth?: false
    ) => {
      if (actionInProgress) return;

      setActionInProgress(true);

      try {
        const adapter = getTuiDaemonAdapter();

        if (type === 'http' || type === 'sse') {
          await adapter.addMcpServer(sessionId, {
            name,
            type,
            url: urlOrCommand,
            headers,
            oauth,
          });
        } else {
          const commandParts = shellQuote
            .parse(urlOrCommand)
            .map((part) => part.toString());

          const command = commandParts[0] || '';
          const args = commandParts.slice(1);

          await adapter.addMcpServer(sessionId, {
            name,
            type,
            command,
            args,
          });
        }

        addEphemeralSystemMessage(
          getI18n().t('commands:slashMessages.addedMcpServer', { name }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        await loadData();
        setViewStack([
          { type: ViewType.ServerList },
          {
            type: ViewType.ServerDetail,
            data: { serverName: normalizeServerName(name) },
          },
        ]);
      } catch (error) {
        addEphemeralSystemMessage(
          t('common:mcpViews.navigator.failedAddServer', {
            error: error instanceof Error ? error.message : String(error),
          }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        logException(error, 'Failed to add server', {
          name,
          type,
          url: urlOrCommand,
        });
      } finally {
        setActionInProgress(false);
      }
    },
    [actionInProgress, sessionId, addEphemeralSystemMessage, loadData, t]
  );

  const handleToggleTool = useCallback(
    async ({
      serverName,
      toolName,
      isCurrentlyDisabled,
    }: {
      serverName: string;
      toolName: string;
      isCurrentlyDisabled: boolean;
    }) => {
      if (actionInProgress) return;
      setActionInProgress(true);

      try {
        const adapter = getTuiDaemonAdapter();
        await adapter.toggleMcpTool(
          sessionId,
          serverName,
          toolName,
          isCurrentlyDisabled // enabled = true if currently disabled
        );

        // Optimistically update tools state
        setTools((prev) =>
          prev.map((tool) =>
            tool.serverName === serverName && tool.name === toolName
              ? { ...tool, isEnabled: isCurrentlyDisabled }
              : tool
          )
        );

        // Also update server enabledToolCount to keep UI consistent
        const delta = isCurrentlyDisabled ? 1 : -1;
        setServers((prev) =>
          prev.map((s) =>
            s.name === serverName
              ? { ...s, enabledToolCount: s.enabledToolCount + delta }
              : s
          )
        );
      } catch (error) {
        addEphemeralSystemMessage(
          t('common:mcpViews.navigator.failedToggleTool', {
            action: isCurrentlyDisabled
              ? t('common:mcpViews.toolActions.enableTool').toLowerCase()
              : t('common:mcpViews.toolActions.disableTool').toLowerCase(),
            error:
              error instanceof Error
                ? error.message
                : t('common:mcpViews.navigator.unknownError'),
          }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        logException(
          error,
          isCurrentlyDisabled
            ? 'Failed to enable tool'
            : 'Failed to disable tool'
        );
      } finally {
        setActionInProgress(false);
      }
    },
    [actionInProgress, sessionId, addEphemeralSystemMessage]
  );

  const canToggleServerTools = useCallback(
    (serverName: string) =>
      servers.find((item) => item.name === serverName)?.memberCanChangeTools ??
      true,
    [servers]
  );

  const handleOverviewToggleTool = useCallback(
    async (serverName: string, toolName: string) => {
      if (actionInProgress || !canToggleServerTools(serverName)) return;
      const tool = tools.find(
        (item) => item.serverName === serverName && item.name === toolName
      );
      const isCurrentlyDisabled = tool ? !tool.isEnabled : false;
      await handleToggleTool({ serverName, toolName, isCurrentlyDisabled });
    },
    [actionInProgress, canToggleServerTools, tools, handleToggleTool]
  );

  const handleOverviewToggleServer = useCallback(
    async (serverName: string) => {
      if (actionInProgress || !canToggleServerTools(serverName)) return;
      setActionInProgress(true);

      try {
        const adapter = getTuiDaemonAdapter();
        const serverTools = tools.filter(
          (tool) => tool.serverName === serverName
        );
        const allDisabled = serverTools.every((tool) => !tool.isEnabled);

        await Promise.all(
          serverTools.map((tool) =>
            adapter.toggleMcpTool(sessionId, serverName, tool.name, allDisabled)
          )
        );

        setTools((prev) =>
          prev.map((tool) =>
            tool.serverName === serverName
              ? { ...tool, isEnabled: allDisabled }
              : tool
          )
        );
      } catch (error) {
        addEphemeralSystemMessage(
          t('common:mcpViews.navigator.failedToggleServerTools', {
            error:
              error instanceof Error
                ? error.message
                : t('common:mcpViews.navigator.unknownError'),
          }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        logException(error, 'Failed to toggle server tools');
        // Reconcile state with daemon after partial failure
        void loadData();
      } finally {
        setActionInProgress(false);
      }
    },
    [
      actionInProgress,
      canToggleServerTools,
      tools,
      sessionId,
      addEphemeralSystemMessage,
      loadData,
    ]
  );

  const handleOverviewToggleAll = useCallback(async () => {
    if (actionInProgress) return;
    const toggleableTools = tools.filter((tool) =>
      canToggleServerTools(tool.serverName)
    );
    if (toggleableTools.length === 0) return;
    setActionInProgress(true);

    try {
      const adapter = getTuiDaemonAdapter();
      const allEnabled = toggleableTools.every((tool) => tool.isEnabled);

      const results = await Promise.allSettled(
        toggleableTools.map((tool) =>
          adapter.toggleMcpTool(
            sessionId,
            tool.serverName,
            tool.name,
            !allEnabled
          )
        )
      );

      const failures = results.filter((r) => r.status === 'rejected');
      if (failures.length > 0) {
        const firstError =
          failures[0].status === 'rejected' ? failures[0].reason : undefined;
        addEphemeralSystemMessage(
          t('common:mcpViews.navigator.failedToggleAllTools', {
            error:
              firstError instanceof Error
                ? firstError.message
                : t('common:mcpViews.navigator.unknownError'),
          }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        logException(firstError, 'Failed to toggle all tools');
        // Reconcile state with daemon after partial failure
        void loadData();
      } else {
        setTools((prev) =>
          prev.map((tool) =>
            canToggleServerTools(tool.serverName)
              ? { ...tool, isEnabled: !allEnabled }
              : tool
          )
        );
      }
    } catch (error) {
      logException(error, 'Failed to toggle all tools (unexpected)');
      void loadData();
    } finally {
      setActionInProgress(false);
    }
  }, [
    actionInProgress,
    canToggleServerTools,
    tools,
    sessionId,
    addEphemeralSystemMessage,
    loadData,
  ]);

  const handleAddFromRegistry = useCallback(
    async (selected: RegistryServer) => {
      if (actionInProgress) return;

      setRegistryError(undefined);

      // The catalog can drop or change the entry after the detail rendered.
      const registryServer = getRegistryServers().find(
        (server) => server.name === selected.name
      );
      if (!registryServer) {
        setRegistryError(t('common:mcpViews.navigator.errorRegistryNotFound'));
        return;
      }
      if (!registryServer.type) return;

      const existingServerNames = getAddTakenServerNames(servers);
      if (
        existingServerNames.includes(
          normalizeServerName(registryServer.name).toLowerCase()
        )
      ) {
        setRegistryError(
          t('common:mcpViews.navigator.serverAlreadyExists', {
            name: registryServer.name,
          })
        );
        return;
      }

      setActionInProgress(true);

      try {
        const adapter = getTuiDaemonAdapter();
        await adapter.addMcpServer(sessionId, {
          name: registryServer.name,
          type: registryServer.type,
          url:
            registryServer.type === 'http' || registryServer.type === 'sse'
              ? registryServer.url
              : undefined,
          command:
            registryServer.type === 'stdio'
              ? registryServer.command
              : undefined,
          args:
            registryServer.type === 'stdio' ? registryServer.args : undefined,
        });

        addEphemeralSystemMessage(
          getI18n().t('commands:slashMessages.addedMcpServer', {
            name: registryServer.displayName,
          }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );

        const serverList = await loadData();

        const normalizedName = normalizeServerName(registryServer.name);
        setViewStack([
          { type: ViewType.ServerList },
          {
            type: ViewType.ServerDetail,
            data: { serverName: normalizedName },
          },
        ]);

        const addedServer = serverList.find(
          (server) => normalizeServerName(server.name) === normalizedName
        );
        if (
          registryServer.type !== 'stdio' &&
          addedServer?.requiresAuth &&
          !addedServer.hasAuthTokens
        ) {
          void handleAuthenticate(normalizedName);
        }
      } catch (error) {
        addEphemeralSystemMessage(
          t('common:mcpViews.navigator.failedAddServer', {
            error: error instanceof Error ? error.message : String(error),
          }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        logException(error, 'Failed to add server from registry', {
          name: registryServer.name,
          type: registryServer.type,
        });
      } finally {
        setActionInProgress(false);
      }
    },
    [
      actionInProgress,
      servers,
      sessionId,
      addEphemeralSystemMessage,
      loadData,
      handleAuthenticate,
      t,
    ]
  );

  // Per-view selection callbacks. Each view owns its selection state via
  // useMenuListSelection and reports the chosen row here; the navigator only
  // maps rows to navigation/actions.
  const handleSelectServerListEntry = useCallback(
    (entry: ServerListEntry) => {
      switch (entry.kind) {
        case ServerListEntryKind.Server:
          pushView({
            type: ViewType.ServerDetail,
            data: { serverName: entry.server.name },
          });
          break;
        case ServerListEntryKind.Connector:
          void openConnectorsSettings();
          break;
        case ServerListEntryKind.BrowseConnectors:
          pollConnectorsRef.current?.();
          void openConnectorsSettings();
          break;
        case ServerListEntryKind.ManageAllTools:
          pushView({ type: ViewType.ToolsOverview });
          break;
        case ServerListEntryKind.AddFromRegistry:
          pushView({ type: ViewType.RegistryList });
          break;
        case ServerListEntryKind.AddManually:
          pushView({ type: ViewType.AddServer });
          break;
        default:
          // Headers, spacers, and the empty-state row are not selectable, so
          // Enter never fires for them.
          break;
      }
    },
    [pushView, openConnectorsSettings]
  );

  const handleSelectServerAction = useCallback(
    (serverName: string, action: ServerAction) => {
      switch (action) {
        case ServerAction.ViewTools:
          pushView({
            type: ViewType.ToolsList,
            data: { serverName },
          });
          break;
        case ServerAction.Authenticate:
        case ServerAction.Reauthenticate:
          void handleAuthenticate(serverName);
          break;
        case ServerAction.ClearAuth:
          void handleClearAuth(serverName);
          break;
        case ServerAction.Enable:
          void handleToggleEnabled(serverName, true);
          break;
        case ServerAction.Disable:
          void handleToggleEnabled(serverName, false);
          break;
        case ServerAction.Retry:
          void handleRetry(serverName);
          break;
        case ServerAction.Remove:
          void handleRemove(serverName);
          break;
        default:
          break;
      }
    },
    [
      pushView,
      handleAuthenticate,
      handleClearAuth,
      handleToggleEnabled,
      handleRetry,
      handleRemove,
    ]
  );

  const handleSelectToolAction = useCallback(
    (serverName: string, toolName: string, action: ToolAction) => {
      switch (action) {
        case ToolAction.Enable:
          void handleToggleTool({
            serverName,
            toolName,
            isCurrentlyDisabled: true,
          });
          break;
        case ToolAction.Disable:
          void handleToggleTool({
            serverName,
            toolName,
            isCurrentlyDisabled: false,
          });
          break;
        case ToolAction.Back:
          popView();
          break;
        default:
          break;
      }
    },
    [handleToggleTool, popView]
  );

  useKeypressHandler((event) => {
    if (actionInProgress) return;

    if (
      currentView.type === ViewType.ServerList &&
      plainChar(event)?.toLowerCase() === 'r'
    ) {
      if (mcpLoadState !== McpLoadState.Loading) void loadData();
      void refreshConnectorsRef.current?.();
      // Otherwise an account change arrives only on the timed refresh. A list
      // that changes reloads the servers, which reports MCP status here.
      void SettingsManager.getInstance().refreshUserCloudMcpServers();
      return true;
    }

    if (isKey(event, NamedKey.Escape)) {
      // Cancel any in-flight auth so the pending OAuth callback doesn't
      // linger and get cancelled by the next Authenticate attempt. The
      // driver treats this cancellation as the CIMD demotion signal, so the
      // user's next Authenticate goes straight to dynamic registration.
      if (authInProgress && authServerName) {
        void getTuiDaemonAdapter()
          .cancelMcpAuth(sessionId, authServerName)
          .catch(() => {});
        setAuthInProgress(false);
        setAuthServerName(null);
        return true;
      }

      if (viewStack.length > 1) {
        popView();
      } else {
        onExit();
      }
      return true;
    }
  });

  // While an action is in flight, swallow every key ABOVE the views'
  // Navigation layer: the active view stays mounted (hidden) so its keyed
  // selection survives the busy transition, but it must not respond to input.
  useKeypressHandler(() => true, {
    isActive: actionInProgress && !authInProgress && !activeAuthPending,
    layer: KeypressLayer.Overlay,
  });

  // Stack the "applies next turn" notice above any navigator view whose changes
  // (add/remove a server, enable/disable a tool) won't take effect until the
  // running turn ends. While an action is in flight the view stays MOUNTED but
  // hidden below the processing line (keys are swallowed above): unmounting it
  // here would throw away the view's keyed selection and snap focus back to
  // the first row when the action completes. The wrapper shape is identical on
  // every render so React never remounts the subtree.
  const withBusyNotice = (view: ReactNode): ReactNode => (
    <Box flexDirection="column">
      {busyNotice}
      {actionInProgress ? (
        <Box marginTop={1}>
          <Text color={COLORS.primary}>
            {t('common:mcpViews.navigator.processing')}
          </Text>
        </Box>
      ) : null}
      <Box flexDirection="column" display={actionInProgress ? 'none' : 'flex'}>
        {view}
      </Box>
    </Box>
  );

  if (activeAuthPending) {
    return (
      <Box marginTop={1} flexDirection="column">
        <Text bold>{activeAuthPending.message}</Text>
        <Box marginTop={1} flexDirection="column">
          <Text color={COLORS.text.muted}>
            {t('common:mcpViews.navigator.escToGoBack')}
          </Text>
          <Text>
            {makeHyperlink(
              sanitizeInlineText(activeAuthPending.authUrl),
              activeAuthPending.authUrl
            )}
          </Text>
        </Box>
      </Box>
    );
  }

  if (authInProgress) {
    return (
      <Box marginTop={1} flexDirection="column">
        <Text color={COLORS.primary}>
          {t('common:mcpViews.navigator.processing')}
        </Text>
        <Text color={COLORS.text.muted}>
          {t('common:mcpViews.navigator.escToGoBack')}
        </Text>
      </Box>
    );
  }

  const connectingServerNames = new Set([
    ...reloadingServers,
    ...postAuthConnectingServers,
  ]);

  switch (currentView.type) {
    case ViewType.ServerList:
      return withBusyNotice(
        <ServerListView
          mcpLoadState={mcpLoadState}
          connectingServers={connectingServerNames}
          connectorsUpdating={connectorsUpdating}
          connectorsLastUpdated={connectorsLastUpdated}
          connectorsUpdateFailed={connectorsUpdateFailed}
          connectorsRateLimitedUntil={connectorsRateLimitedUntil}
          entries={serverListEntries}
          onSelectEntry={handleSelectServerListEntry}
          paneHeight={paneHeight}
        />
      );

    case ViewType.ServerDetail: {
      const serverName = currentView.data?.serverName;
      if (!serverName) {
        return (
          <Box marginTop={1}>
            <Text color={COLORS.error}>
              {t('common:mcpViews.navigator.errorNoServer')}
            </Text>
          </Box>
        );
      }

      const server = servers.find((s) => s.name === serverName);

      return withBusyNotice(
        <ServerDetailView
          server={server || null}
          onSelectAction={(action) =>
            handleSelectServerAction(serverName, action)
          }
          connectingServers={connectingServerNames}
          paneHeight={paneHeight}
        />
      );
    }

    case ViewType.ToolsList: {
      const serverName = currentView.data?.serverName;
      if (!serverName) {
        return (
          <Box marginTop={1}>
            <Text color={COLORS.error}>
              {t('common:mcpViews.navigator.errorNoServer')}
            </Text>
          </Box>
        );
      }

      const serverTools = tools.filter(
        (item) => item.serverName === serverName
      );

      return withBusyNotice(
        <ToolsListView
          serverLabel={
            servers.find((s) => s.name === serverName)?.displayName ??
            serverName
          }
          tools={serverTools}
          onSelectTool={(toolName) =>
            pushView({
              type: ViewType.ToolDetail,
              data: { serverName, toolName },
            })
          }
          paneHeight={paneHeight}
        />
      );
    }

    case ViewType.ToolDetail: {
      const { serverName, toolName } = currentView.data || {};
      if (!serverName || !toolName) {
        return (
          <Box marginTop={1}>
            <Text color={COLORS.error}>
              {t('common:mcpViews.navigator.errorNoTool')}
            </Text>
          </Box>
        );
      }

      const tool =
        tools.find(
          (item) => item.serverName === serverName && item.name === toolName
        ) ?? null;

      return withBusyNotice(
        <ToolDetailView
          serverName={serverName}
          tool={tool}
          canToggleTool={canToggleServerTools(serverName)}
          onSelectAction={(action) =>
            handleSelectToolAction(serverName, toolName, action)
          }
          paneHeight={paneHeight}
        />
      );
    }

    case ViewType.ToolsOverview: {
      return withBusyNotice(
        <ToolsOverviewView
          tools={tools}
          paneHeight={paneHeight}
          onToggleTool={handleOverviewToggleTool}
          onToggleServer={handleOverviewToggleServer}
          onToggleAll={handleOverviewToggleAll}
          canToggleServerTools={canToggleServerTools}
          onViewToolDetail={(serverName, toolName) => {
            pushView({
              type: ViewType.ToolDetail,
              data: { serverName, toolName },
            });
          }}
        />
      );
    }

    case ViewType.AddServer: {
      const existingServerNames = getAddTakenServerNames(servers);

      return withBusyNotice(
        <AddServerView
          onSubmit={handleAddServer}
          existingServerNames={existingServerNames}
        />
      );
    }

    case ViewType.RegistryList: {
      return withBusyNotice(
        <RegistryListView
          mcpPolicy={mcpPolicy}
          paneHeight={paneHeight}
          onSelect={(server) => {
            pushView({
              type: ViewType.RegistryDetail,
              data: { serverName: server.name },
            });
          }}
        />
      );
    }

    case ViewType.RegistryDetail: {
      const serverName = currentView.data?.serverName;
      if (!serverName) {
        return (
          <Box marginTop={1}>
            <Text color={COLORS.error}>
              {t('common:mcpViews.navigator.errorNoRegistryServer')}
            </Text>
          </Box>
        );
      }

      const registryServer = registryServers.find(
        (s: RegistryServer) => s.name === serverName
      );

      if (!registryServer) {
        return (
          <Box marginTop={1}>
            <Text color={COLORS.error}>
              {t('common:mcpViews.navigator.errorRegistryNotFound')}
            </Text>
          </Box>
        );
      }

      return withBusyNotice(
        <RegistryDetailView
          server={registryServer}
          paneHeight={paneHeight}
          onAdd={() => {
            void handleAddFromRegistry(registryServer);
          }}
          onBack={popView}
          errorMessage={registryError}
        />
      );
    }

    default:
      return (
        <Box marginTop={1}>
          <Text color={COLORS.error}>
            {t('common:mcpViews.navigator.unknownViewType')}
          </Text>
        </Box>
      );
  }
}
