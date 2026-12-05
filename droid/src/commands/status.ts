import * as path from 'path';

import { FactoryRegion } from '@factory/common/shared';
import { AutonomyMode } from '@factory/droid-sdk-core/protocol/shared';
import { logException } from '@factory/logging';
import {
  getActiveOrganizationId,
  getAuthToken,
  getValidAuthedUser,
  getCustomerPremOrigin,
  resolveCliApiBaseUrl,
} from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli';
import { fetch } from '@factory/utils/api/fetch';
import { getFactoryDirName } from '@factory/utils/environment';

import { getCommandSession } from '@/commands/_helpers/commandSession';
import { SlashCommand, CommandContext, CommandResult } from '@/commands/types';
import { getMachineDaemonVersionLabel } from '@/components/droids-view/utils';
import { getRuntimeAuthConfig } from '@/environment';
import { getI18n } from '@/i18n';
import { getTuiModelConfig } from '@/models/config';
import { PaneKind } from '@/panes/enums';
import { getSessionService } from '@/services/SessionService';
import { calculateSessionMetrics } from '@/utils/messageUtils';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type {
  GlobalApiHealth,
  HealthResponse as PremHealthResponse,
} from '@factory/common/api/prem';

/** Structured, render-agnostic snapshot the StatusPane is built from. */
interface StatusPaneData {
  version: string;
  modeDisplay: string;
  sessionId: string | null;
  parentSessionId: string | null;
  /**
   * The own name of a droid's machine elsewhere, not its template's, so a
   * template computer is told apart from its siblings. Its IDE and data stay
   * off.
   */
  remoteMachine?: string;
  /** The daemon version label of `remoteMachine`, once known. */
  remoteMachineVersion?: string;
  /** The template `remoteMachine` was made from, for a template computer. */
  remoteTemplate?: string;
  workingDirectory: string;
  ideStatus: string;
  auth:
    | { kind: 'airgap' }
    | { kind: 'user'; email?: string; userId: string; orgId: string }
    | { kind: 'key' }
    | { kind: 'none' };
  modelName: string;
  sessionsDir: string;
  backend: {
    premHost: string | undefined;
    globalHost: string;
    region: string | null;
    clientIp: string | null | undefined;
    deploySha: string | null;
  };
  devMetrics?: { staticBoundaryIndex: number; totalMessages: number };
}

const HEALTH_TIMEOUT_MS = 3_000;
let statusInvocationGeneration = 0;

function formatStatusValue(value: string | null | undefined): string {
  const trimmed = value?.trim();
  return trimmed || '—';
}

async function fetchBackendHealth({
  premHost,
  globalHost,
}: Pick<StatusPaneData['backend'], 'premHost' | 'globalHost'>): Promise<
  Pick<StatusPaneData['backend'], 'region' | 'clientIp' | 'deploySha'>
> {
  const healthUrl = premHost
    ? `${premHost}/api/external/health`
    : `${globalHost}/api/health`;

  try {
    const response = await fetch(healthUrl, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });

    if (premHost) {
      const health = (await response.json()) as PremHealthResponse;
      return {
        region: health.globalApi?.region ?? null,
        clientIp: health.clientIp,
        deploySha: health.globalApi?.deploySha ?? null,
      };
    }

    const health = (await response.json()) as GlobalApiHealth;
    return {
      region: health.region,
      clientIp: health.clientIp,
      deploySha: health.deploySha,
    };
  } catch {
    return {
      region: null,
      clientIp: null,
      deploySha: null,
    };
  }
}

/**
 * Pure builder: turns a {@link StatusPaneData} snapshot into the pane body rows
 * (one string per visual row). Kept side-effect free so it is unit-testable in
 * isolation; the surrounding pane border supplies the title/frame.
 */
function buildStatusLines(data: StatusPaneData): string[] {
  const t = getI18n().t;

  const lines: string[] = [
    `${t('common:statusCommand.versionLabel')}     v${data.version}`,
    `   • ${t('common:statusCommand.modeLabel')}            ${data.modeDisplay}`,
    '',
    `${t('common:statusCommand.sessionHeader')}`,
    `   • ${t('common:statusCommand.idLabel')}              ${data.sessionId || t('common:statusCommand.noActiveSession')}`,
    ...(data.parentSessionId
      ? [
          `   • ${t('common:statusCommand.parentIdLabel')}       ${data.parentSessionId}`,
        ]
      : []),
    ...(data.remoteMachine
      ? [
          `   • ${t('common:statusCommand.machineLabel')}         ${sanitizeTerminalDisplayText(data.remoteMachine, { stripSgr: true })}${data.remoteMachineVersion ? ` ${data.remoteMachineVersion}` : ''}`,
        ]
      : []),
    ...(data.remoteTemplate
      ? [
          `   • ${t('common:statusCommand.environmentLabel')}     ${sanitizeTerminalDisplayText(data.remoteTemplate, { stripSgr: true })}`,
        ]
      : []),
    `   • ${t('common:statusCommand.workingDirLabel')}     ${data.workingDirectory}`,
    '',
    ...(data.remoteMachine
      ? []
      : [
          `${t('common:statusCommand.ideHeader')}`,
          `   • ${t('common:statusCommand.statusLabel')}          ${data.ideStatus}`,
          '',
        ]),
    `${t('common:statusCommand.authHeader')}`,
  ];

  switch (data.auth.kind) {
    case 'airgap':
      lines.push(
        `   • ${t('common:statusCommand.statusLabel')}          Airgap`
      );
      break;
    case 'user':
      lines.push(
        `   • ${t('common:statusCommand.statusLabel')}          ${t('common:statusCommand.authenticated')}`,
        ...(data.auth.email
          ? [
              `   • ${t('common:statusCommand.emailLabel')}           ${data.auth.email}`,
            ]
          : []),
        `   • ${t('common:statusCommand.userIdLabel')}         ${data.auth.userId}`,
        `   • ${t('common:statusCommand.orgIdLabel')}          ${data.auth.orgId}`
      );
      break;
    case 'key':
      lines.push(
        `   • ${t('common:statusCommand.statusLabel')}          ${t('common:statusCommand.authenticatedViaKey')}`
      );
      break;
    default:
      lines.push(
        `   • ${t('common:statusCommand.statusLabel')}          ${t('common:statusCommand.notAuthenticated')}`
      );
  }

  lines.push(
    '',
    `${t('common:statusCommand.modelHeader')}`,
    `   • ${t('common:statusCommand.selectedLabel')}        ${data.modelName}`,
    '',
    `${t('common:statusCommand.backendHeader')}`,
    `   • ${t('common:statusCommand.regionLabel')}            ${formatStatusValue(data.backend.region)}`,
    `   • ${t('common:statusCommand.globalHostLabel')}       ${sanitizeTerminalDisplayText(data.backend.globalHost, { stripSgr: true })}`,
    `   • ${t('common:statusCommand.premHostLabel')}         ${sanitizeTerminalDisplayText(formatStatusValue(data.backend.premHost), { stripSgr: true })}`,
    `   • ${t('common:statusCommand.clientIpLabel')}         ${formatStatusValue(data.backend.clientIp)}`,
    `   • ${t('common:statusCommand.deployShaLabel')}        ${formatStatusValue(data.backend.deploySha)}`
  );
  if (!data.remoteMachine) {
    lines.push(
      '',
      `${t('common:statusCommand.dataHeader')}`,
      `   • ${t('common:statusCommand.sessionsDirLabel')}    ${data.sessionsDir}`
    );
  }

  if (data.devMetrics) {
    lines.push(
      '',
      `${t('common:statusCommand.devMetricsHeader')}`,
      `   • ${t('common:statusCommand.staticBoundaryLabel')} ${data.devMetrics.staticBoundaryIndex}`,
      `   • ${t('common:statusCommand.totalMessagesLabel')}  ${data.devMetrics.totalMessages}`
    );
  }

  return lines;
}

async function refreshStatusPane({
  context,
  data,
  initialLines,
  invocationGeneration,
  airgapEnabled,
}: {
  context: CommandContext;
  data: StatusPaneData;
  initialLines: string[];
  invocationGeneration: number;
  airgapEnabled: boolean | undefined;
}): Promise<void> {
  try {
    const { premHost, globalHost, region } = data.backend;
    const backendHealthPromise = airgapEnabled
      ? Promise.resolve({
          region: null,
          clientIp: null,
          deploySha: null,
        })
      : fetchBackendHealth({ premHost, globalHost });

    let devMetrics: StatusPaneData['devMetrics'];
    const messageEvents =
      process.env.FACTORY_ENV !== 'production' &&
      data.sessionId &&
      !data.remoteMachine
        ? getCommandSession(context).getMessageEvents()
        : undefined;
    if (messageEvents) {
      try {
        devMetrics = calculateSessionMetrics(await messageEvents) ?? undefined;
      } catch (error) {
        logException(error, 'Failed to calculate development metrics');
      }
    }

    const backendHealth = await backendHealthPromise;
    if (
      invocationGeneration !== statusInvocationGeneration ||
      (context.isPaneActive && !context.isPaneActive(PaneKind.Status))
    ) {
      return;
    }

    const resolvedLines = buildStatusLines({
      ...data,
      backend: {
        premHost,
        globalHost,
        ...backendHealth,
        region: backendHealth.region ?? region,
      },
      devMetrics,
    });

    if (
      resolvedLines.length !== initialLines.length ||
      resolvedLines.some((line, index) => line !== initialLines[index])
    ) {
      context.openPane?.(PaneKind.Status, { lines: resolvedLines });
    }
  } catch (error) {
    logException(error, 'Error refreshing status pane');
  }
}

// eslint-disable-next-line factory/constants-file-organization
export const statusCommand: SlashCommand = {
  name: 'status',
  description: 'Show current CLI status and configuration',
  execute: async (
    _args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    try {
      const invocationGeneration = ++statusInvocationGeneration;
      const t = getI18n().t;

      // Get version
      const version = process.env.CLI_VERSION || 'unknown';

      // Get session info
      const session = getCommandSession(context);
      const currentSessionId = session.sessionId;
      const parentSessionId = getSessionService().getParentSessionId(
        currentSessionId || undefined
      );

      const remote = context.remoteDroid;
      const workingDirectory = sanitizeTerminalDisplayText(
        formatStatusValue(remote ? remote.cwd : session.getCwd()),
        { stripSgr: true }
      );

      // Get IDE integration status
      const ideConnected = !!process.env.FACTORY_VSCODE_MCP_PORT;
      const ideStatus = ideConnected
        ? t('common:statusCommand.ideConnected', {
            port: process.env.FACTORY_VSCODE_MCP_PORT,
          })
        : t('common:statusCommand.ideNotConnected');

      // Get auth info
      const runtimeAuthConfig = getRuntimeAuthConfig();
      const customerOrigin = getCustomerPremOrigin(runtimeAuthConfig);
      const user = await getValidAuthedUser(runtimeAuthConfig);
      const activeOrganizationId = user
        ? await getActiveOrganizationId(runtimeAuthConfig)
        : null;
      let auth: StatusPaneData['auth'];
      if (runtimeAuthConfig.airgapEnabled) {
        auth = { kind: 'airgap' };
      } else if (user) {
        auth = {
          kind: 'user',
          email: user.email,
          userId: user.userId,
          orgId: formatStatusValue(activeOrganizationId ?? user.orgId),
        };
      } else if (!customerOrigin && (await getAuthToken(runtimeAuthConfig))) {
        auth = { kind: 'key' };
      } else {
        auth = { kind: 'none' };
      }

      const region = user?.region ?? FactoryRegion.Global;
      const premHost = customerOrigin ?? user?.premBaseHostV2;
      const globalHost = resolveCliApiBaseUrl(runtimeAuthConfig, region);

      // Show the user's choice ("Auto Model"), not the routed concrete pick.
      const modelName = getTuiModelConfig(
        session.getDisplayModelId()
      ).displayName;

      // Get current mode
      const isAGI = session.isMissionMode();
      const currentMode = session.getAutonomyMode();
      const modeDisplay = isAGI
        ? t('common:statusCommand.missionPreview')
        : currentMode === AutonomyMode.Spec
          ? t('common:statusCommand.specMode')
          : currentMode === AutonomyMode.AutoLow
            ? t('common:statusCommand.autoModeLow')
            : currentMode === AutonomyMode.AutoMedium
              ? t('common:statusCommand.autoModeMedium')
              : currentMode === AutonomyMode.AutoHigh
                ? t('common:statusCommand.autoModeHigh')
                : t('common:statusCommand.normalMode');

      const data: StatusPaneData = {
        version,
        modeDisplay,
        sessionId: currentSessionId,
        parentSessionId,
        remoteMachine: remote?.computerName,
        remoteMachineVersion: getMachineDaemonVersionLabel(
          remote?.daemonVersion
        ),
        remoteTemplate: remote?.templateName,
        workingDirectory,
        ideStatus,
        auth,
        modelName,
        backend: {
          premHost,
          globalHost,
          region,
          clientIp: null,
          deploySha: null,
        },
        sessionsDir: path.join(
          getFactoryHome(),
          getFactoryDirName(),
          'sessions'
        ),
      };

      // Show routing immediately. The health probe can take up to three
      // seconds, so it must not block the pane or later replace another pane
      // the user opened while waiting.
      if (invocationGeneration !== statusInvocationGeneration) {
        return { handled: true, shouldRunAgent: false };
      }
      const initialLines = buildStatusLines(data);
      context.openPane?.(PaneKind.Status, { lines: initialLines });
      // The submit path clears the composer when this command resolves, so
      // awaiting the probe here would erase whatever the user typed after
      // closing the pane.
      void refreshStatusPane({
        context,
        data,
        initialLines,
        invocationGeneration,
        airgapEnabled: runtimeAuthConfig.airgapEnabled,
      });

      return { handled: true, shouldRunAgent: false };
    } catch (error) {
      logException(error, 'Error executing status command');
      return { handled: true, shouldRunAgent: false };
    }
  },
};
