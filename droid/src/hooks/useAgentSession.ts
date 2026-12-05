/**
 * Unified hook for agent session management.
 * Combines SessionController state/actions with AgentEventBus subscriptions.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { DroidWorkingState } from '@factory/droid-sdk-core/protocol/droid';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';

import {
  getSessionController,
  resetSessionController,
  type CreateSessionParams,
  type SessionSettings,
  type ModelSwitchResult,
  type McpOperationResult,
} from '@/controllers/SessionController';
import {
  AgentEvent,
  subscribeToMultipleAgentEvents,
} from '@/events/AgentEventBus';

import type { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export interface UseAgentSessionOptions {
  /** If true, resets the SessionController singleton */
  reset?: boolean;
  /**
   * Hears each session id in the tick that publishes it, before the render
   * that shows it.
   */
  onSessionId?: (sessionId: string) => void;
}

// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export interface UseAgentSessionReturn {
  // Session state
  sessionId: string | null;
  settings: SessionSettings;
  workingState: DroidWorkingState;
  isInitialized: boolean;

  // Session actions
  createSession: (
    params: CreateSessionParams &
      Required<Pick<CreateSessionParams, 'startCause'>>
  ) => Promise<string>;
  loadSession: (
    params: Parameters<
      ReturnType<typeof getSessionController>['loadSession']
    >[0]
  ) => ReturnType<ReturnType<typeof getSessionController>['loadSession']>;
  reloadRemoteSession: ReturnType<
    typeof getSessionController
  >['reloadRemoteSession'];

  // Settings actions
  applySettings: (updates: Partial<SessionSettings>) => void;
  switchModel: (
    modelId: string,
    reasoningEffort?: Parameters<
      ReturnType<typeof getSessionController>['switchModel']
    >[1]
  ) => Promise<ModelSwitchResult>;
  switchSpecModeModel: (
    modelId: string,
    reasoningEffort?: Parameters<
      ReturnType<typeof getSessionController>['switchSpecModeModel']
    >[1]
  ) => Promise<ModelSwitchResult>;
  /** Enter Fusion; throws when the session cannot use it. */
  applyFusionSelection: (
    reasoningEffort?: ReasoningEffort
  ) => Promise<ModelSwitchResult>;
  leaveFusion: () => void;

  // State actions
  setWorkingState: (state: DroidWorkingState) => void;

  // MCP actions
  toggleMcpServer: (
    serverName: string,
    enabled: boolean,
    settingsLevel: SettingsLevel
  ) => Promise<McpOperationResult>;
  authenticateMcpServer: (serverName: string) => Promise<McpOperationResult>;
  clearMcpAuth: (serverName: string) => Promise<McpOperationResult>;
}

/**
 * Unified hook for agent session management.
 *
 * @example
 * ```tsx
 * const {
 *   sessionId,
 *   settings,
 *   workingState,
 *   createSession,
 *   loadSession,
 *   applySettings,
 *   setWorkingState,
 * } = useAgentSession();
 * ```
 */
export function useAgentSession(
  options: UseAgentSessionOptions = {}
): UseAgentSessionReturn {
  const { reset = false } = options;
  const onSessionIdRef = useRef(options.onSessionId);
  onSessionIdRef.current = options.onSessionId;

  // Get or create the singleton controller
  const controllerRef = useRef<ReturnType<typeof getSessionController> | null>(
    null
  );
  if (!controllerRef.current) {
    if (reset) {
      resetSessionController();
    }
    controllerRef.current = getSessionController();
  }
  const controller = controllerRef.current;

  // Local state that mirrors controller state
  const [sessionId, setSessionId] = useState<string | null>(
    controller.getSessionId()
  );
  const [workingState, setWorkingStateLocal] = useState<DroidWorkingState>(
    controller.getWorkingState()
  );
  const [settings, setSettings] = useState<SessionSettings>(
    controller.getSettings()
  );

  // The controller emits SessionCreated or SessionLoaded before a call that
  // changes the session returns, so the two handlers below are the only
  // places that publish its id.
  const publishSessionId = useCallback((id: string) => {
    onSessionIdRef.current?.(id);
    setSessionId(id);
  }, []);

  // Subscribe to session controller events via AgentEventBus
  useEffect(() => {
    const unsubscribe = subscribeToMultipleAgentEvents({
      [AgentEvent.SettingsUpdated]: (payload) => {
        setSettings((prev) => ({ ...prev, ...payload.settings }));
      },
      [AgentEvent.WorkingStateChanged]: (payload) => {
        setWorkingStateLocal(payload.state);
      },
      [AgentEvent.SessionCreated]: (payload) => {
        publishSessionId(payload.sessionId);
        setSettings(controller.getSettings());
      },
      [AgentEvent.SessionLoaded]: (payload) => {
        publishSessionId(payload.sessionId);
        setSettings(payload.settings);
      },
    });

    return unsubscribe;
  }, [controller, publishSessionId]);

  // Session actions
  const createSession = useCallback(
    async (params: Parameters<UseAgentSessionReturn['createSession']>[0]) => {
      const newSessionId = await controller.createSession(params);
      setSettings(controller.getSettings());
      setWorkingStateLocal(controller.getWorkingState());
      return newSessionId;
    },
    [controller]
  );

  const loadSession = useCallback(
    async (params: Parameters<typeof controller.loadSession>[0]) => {
      const result = await controller.loadSession(params);
      setSettings(controller.getSettings());
      setWorkingStateLocal(controller.getWorkingState());
      return result;
    },
    [controller]
  );

  const reloadRemoteSession = useCallback(
    (...args: Parameters<typeof controller.reloadRemoteSession>) => {
      const result = controller.reloadRemoteSession(...args);
      if (result) {
        setSettings(controller.getSettings());
        setWorkingStateLocal(controller.getWorkingState());
      }
      return result;
    },
    [controller]
  );

  // Settings actions
  const applySettings = useCallback(
    (updates: Partial<SessionSettings>) => {
      controller.applySettings(updates);
    },
    [controller]
  );

  const switchModel = useCallback(
    async (
      modelId: string,
      reasoningEffort?: Parameters<typeof controller.switchModel>[1]
    ) => {
      const result = await controller.switchModel(modelId, reasoningEffort);
      if (result.success) {
        setSettings(controller.getSettings());
      }
      return result;
    },
    [controller]
  );

  const switchSpecModeModel = useCallback(
    async (
      modelId: string,
      reasoningEffort?: Parameters<typeof controller.switchSpecModeModel>[1]
    ) => {
      const result = await controller.switchSpecModeModel(
        modelId,
        reasoningEffort
      );
      if (result.success) {
        setSettings(controller.getSettings());
      }
      return result;
    },
    [controller]
  );

  const applyFusionSelection = useCallback(
    async (reasoningEffort?: ReasoningEffort) => {
      const result = await controller.applyFusionSelection(reasoningEffort);
      if (result.success) {
        setSettings(controller.getSettings());
      }
      return result;
    },
    [controller]
  );

  const leaveFusion = useCallback(() => {
    controller.leaveFusion();
    setSettings(controller.getSettings());
  }, [controller]);

  // State actions
  const setWorkingState = useCallback(
    (state: DroidWorkingState) => {
      controller.setWorkingState(state);
    },
    [controller]
  );

  // MCP actions
  const toggleMcpServer = useCallback(
    (serverName: string, enabled: boolean, settingsLevel: SettingsLevel) =>
      controller.toggleMcpServer(serverName, enabled, settingsLevel),
    [controller]
  );

  const authenticateMcpServer = useCallback(
    (serverName: string) => controller.authenticateMcpServer(serverName),
    [controller]
  );

  const clearMcpAuth = useCallback(
    (serverName: string) => controller.clearMcpAuth(serverName),
    [controller]
  );

  const isInitialized = sessionId !== null;

  return useMemo(
    () => ({
      // State
      sessionId,
      settings,
      workingState,
      isInitialized,

      // Session actions
      createSession,
      loadSession,
      reloadRemoteSession,

      // Settings actions
      applySettings,
      switchModel,
      switchSpecModeModel,
      applyFusionSelection,
      leaveFusion,

      // State actions
      setWorkingState,

      // MCP actions
      toggleMcpServer,
      authenticateMcpServer,
      clearMcpAuth,
    }),
    [
      sessionId,
      settings,
      workingState,
      isInitialized,
      createSession,
      loadSession,
      reloadRemoteSession,
      applySettings,
      switchModel,
      switchSpecModeModel,
      applyFusionSelection,
      leaveFusion,
      setWorkingState,
      toggleMcpServer,
      authenticateMcpServer,
      clearMcpAuth,
    ]
  );
}
