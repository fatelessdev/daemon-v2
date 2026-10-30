import { Box, Text } from 'ink';

import {
  classifyConnectAppResult,
  ConnectAppOutcome,
  connectorDisplayName,
  extractConnectorMagicLinkUrls,
} from '@factory/utils/connectors';
import { toolResultDisplayText } from '@factory/utils/messages';

import { COLORS } from '@/components/chat/themedColors';
import { DefaultTool } from '@/components/tools/implementations/DefaultTool';
import {
  ToolComponent,
  ToolComponentProps,
} from '@/components/tools/registry/types';
import type { ToolResultContent } from '@/hooks/types';
import { getI18n } from '@/i18n';

function getRequestedApp(input: Record<string, unknown>): string | undefined {
  return typeof input.app === 'string' ? input.app : undefined;
}

/**
 * One generic line per ConnectApp call shape. The untruncated app listing and
 * the auth text carrying the magic link are both walls of text in the main
 * chat. A safe connect link is rendered separately below the summary, and the
 * full result stays available in the Ctrl+O detailed transcript.
 */
function getConnectAppLine({
  classification,
}: {
  classification: ReturnType<typeof classifyConnectAppResult>;
}): string {
  const t = getI18n().t;
  const { outcome, connectorSlug } = classification;
  const connector = connectorSlug ? connectorDisplayName(connectorSlug) : '';

  const lines: Record<ConnectAppOutcome, () => string> = {
    [ConnectAppOutcome.ListedApps]: () =>
      t('common:toolDisplay.connectApp.searchedApps', {
        defaultValue: 'Searched connected apps',
      }),
    [ConnectAppOutcome.ConnectLinkReady]: () =>
      t('common:toolDisplay.connectApp.connectToContinue', {
        connector,
        defaultValue: 'Connect {{connector}} to continue',
      }),
    [ConnectAppOutcome.AlreadyConnected]: () =>
      t('common:toolDisplay.connectApp.alreadyConnected', {
        connector,
        defaultValue: '{{connector}} is already connected',
      }),
    [ConnectAppOutcome.Unavailable]: () =>
      t('common:toolDisplay.connectApp.unavailable', {
        defaultValue: 'Connecting apps is unavailable in this session',
      }),
    [ConnectAppOutcome.Failed]: () =>
      connector
        ? t('common:toolDisplay.connectApp.failedConnector', {
            connector,
            defaultValue: 'Could not connect {{connector}}',
          })
        : t('common:toolDisplay.connectApp.failedListing', {
            defaultValue: 'Could not check connected apps',
          }),
  };

  return lines[outcome]();
}

function createConnectAppTool(): ToolComponent {
  return {
    ...DefaultTool,
    suppressDefaultHeaderLabel: true,

    getHeaderLabel(): string {
      return '';
    },

    renderResult({ input, result, isError }: ToolComponentProps) {
      // The line describes an outcome, so there is nothing to say until the
      // call returns; the header spinner already covers the in-flight state.
      if (result === undefined) {
        return null;
      }

      const resultText = toolResultDisplayText(result) || '';
      const classification = classifyConnectAppResult({
        app: getRequestedApp(input),
        resultText,
        isError,
      });
      const connectLink =
        classification.outcome === ConnectAppOutcome.ConnectLinkReady
          ? extractConnectorMagicLinkUrls(resultText)[0]
          : undefined;

      return (
        <Box flexDirection="column">
          <Text color={isError ? COLORS.error : COLORS.text.muted}>
            ↳ {getConnectAppLine({ classification })}
          </Text>
          {connectLink ? (
            <Text color={COLORS.text.secondary}>
              {'  '}
              {connectLink}
            </Text>
          ) : null}
        </Box>
      );
    },

    getSummaryLine(
      input: Record<string, unknown>,
      result: ToolResultContent,
      isError: boolean
    ): string {
      return getConnectAppLine({
        classification: classifyConnectAppResult({
          app: getRequestedApp(input),
          resultText: toolResultDisplayText(result) || '',
          isError,
        }),
      });
    },
  };
}

/**
 * Collapsed CLI renderer for `ConnectApp` results: one line naming the outcome
 * instead of the app listing or the auth text carrying the magic link.
 *
 * Registered for the `ConnectApp` tool name in the tool registry; callers should
 * reach it through `getToolComponent` rather than importing it directly.
 */
export const ConnectAppTool: ToolComponent = createConnectAppTool();
