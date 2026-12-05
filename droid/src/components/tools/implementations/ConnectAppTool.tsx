import { Box, Text } from 'ink';

import { getCachedPrincipalKind } from '@factory/runtime/auth';
import {
  classifyConnectAppResult,
  CONNECT_APP_RATE_LIMITED_USER_NOTICE,
  ConnectAppOutcome,
  connectorDisplayName,
  extractConnectorMagicLinkUrls,
  isConnectorMagicLinkUrl,
  normalizeConnectorMagicLinkUrl,
} from '@factory/utils/connectors';
import { toolResultDisplayText } from '@factory/utils/messages';
import { stripErrorEnvelopes } from '@factory/utils/toolCallGrouping';

import { COLORS } from '@/components/chat/themedColors';
import { isHostStoppedResult } from '@/components/toolHeaderState';
import { DefaultTool } from '@/components/tools/implementations/DefaultTool';
import {
  ToolComponent,
  ToolComponentProps,
} from '@/components/tools/registry/types';
import type { ToolResultContent } from '@/hooks/types';
import { getI18n } from '@/i18n';

/**
 * The line and link a result that asks to connect `connector` shows. A
 * recorded link was minted for whoever the session ran as, so once the
 * session runs as an agent profile's service account (after a move to the
 * profile) it would connect the wrong identity. Only a Manager or an owner of
 * the profile can connect apps for it, from the profile's settings, so the
 * line says that instead and the link is dropped.
 */
export function getConnectLinkNotice({
  connector,
  connectLink,
}: {
  connector: string;
  connectLink: string | undefined;
}): { label: string; connectLink?: string } {
  const t = getI18n().t;
  if (getCachedPrincipalKind() === 'service') {
    return {
      label: t('common:toolDisplay.connectApp.managedByAgentProfile', {
        connector,
      }),
    };
  }
  return {
    label: t('common:toolDisplay.connectApp.connectToContinue', { connector }),
    connectLink,
  };
}

function getRequestedApp(input: Record<string, unknown>): string | undefined {
  return typeof input.app === 'string' ? input.app : undefined;
}

/**
 * A Markdown link with an optional title, an `<https://…>` autolink, or a bare
 * URL. The label excludes `[`, so a run of unmatched brackets is scanned once
 * rather than once per bracket.
 */
const REPLY_LINK_PATTERN =
  /\[([^[\]\n]*)\]\(\s*<?(https:\/\/[^\s<>()"'`]+)>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)|<(https:\/\/[^\s<>()"'`]+)>|(https:\/\/[^\s<>()"'`]+)/gi;
/** Prose punctuation and Markdown emphasis that can follow a bare URL. */
const TRAILING_MARKUP_PATTERN = /[.,!?:;\]}*_~]+$/;

/** The rule connect-link rows use too: any HTTPS URL on a connector host. */
function isConnectLink(url: string): boolean {
  return isConnectorMagicLinkUrl(normalizeConnectorMagicLinkUrl(url));
}

/**
 * Replaces each connect link in assistant text when the session runs as an
 * agent profile's service account, for the reason in getConnectLinkNotice: the
 * reply that shared a link before the move would otherwise still offer it. A
 * Markdown link keeps its text. Each URL is judged whole, so a connect link
 * embedded in another URL leaves that URL intact.
 */
export function withoutAgentProfileConnectLinks(text: string): string {
  if (getCachedPrincipalKind() !== 'service') return text;
  const note = getI18n().t(
    'common:toolDisplay.connectApp.linkManagedByAgentProfile'
  );
  return text.replace(
    REPLY_LINK_PATTERN,
    (
      match: string,
      label: string | undefined,
      markdownUrl: string | undefined,
      autolinkUrl: string | undefined,
      bareUrl: string | undefined
    ) => {
      if (markdownUrl !== undefined) {
        return isConnectLink(markdownUrl) ? `${label ?? ''} ${note}` : match;
      }
      if (autolinkUrl !== undefined) {
        return isConnectLink(autolinkUrl) ? note : match;
      }
      const url = bareUrl ?? match;
      const trailing = TRAILING_MARKUP_PATTERN.exec(url)?.[0] ?? '';
      return isConnectLink(url.slice(0, url.length - trailing.length))
        ? `${note}${trailing}`
        : match;
    }
  );
}

/**
 * One generic line per ConnectApp call shape, and the safe connect link to
 * show below it. The untruncated app listing and the auth text carrying the
 * magic link are both walls of text in the main chat; the full result stays
 * available in the Ctrl+O detailed transcript.
 */
function getConnectAppLine({
  classification,
  resultText,
  isError,
}: {
  classification: ReturnType<typeof classifyConnectAppResult>;
  resultText: string;
  isError: boolean;
}): { label: string; connectLink?: string } {
  // A call the host cancelled, or whose answer was lost, never failed.
  if (isHostStoppedResult(resultText, isError)) {
    return { label: resultText };
  }
  const t = getI18n().t;
  const { outcome, connectorSlug } = classification;
  const connector = connectorSlug ? connectorDisplayName(connectorSlug) : '';
  if (outcome === ConnectAppOutcome.ConnectLinkReady) {
    return getConnectLinkNotice({
      connector,
      connectLink: extractConnectorMagicLinkUrls(resultText)[0],
    });
  }

  const lines: Record<
    Exclude<ConnectAppOutcome, ConnectAppOutcome.ConnectLinkReady>,
    () => string
  > = {
    [ConnectAppOutcome.ListedApps]: () =>
      t('common:toolDisplay.connectApp.searchedApps', {
        defaultValue: 'Searched connected apps',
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
    [ConnectAppOutcome.RateLimited]: () =>
      t('common:toolDisplay.connectApp.rateLimited', {
        defaultValue: CONNECT_APP_RATE_LIMITED_USER_NOTICE,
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

  return { label: lines[outcome]() };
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
      const { label, connectLink } = getConnectAppLine({
        classification,
        resultText,
        isError: isError === true,
      });

      return (
        <Box flexDirection="column">
          <Text color={isError ? COLORS.error : COLORS.text.muted}>
            ↳ {label}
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

    /**
     * The full result, except that a live call's rate-limit notice shows in
     * this session's language rather than the English the worker wrote it in.
     */
    renderDetailedView(props: ToolComponentProps) {
      const resultText = toolResultDisplayText(props.result);
      const notice = stripErrorEnvelopes(resultText);
      if (!props.isError || notice !== CONNECT_APP_RATE_LIMITED_USER_NOTICE) {
        return DefaultTool.renderDetailedView?.(props);
      }
      const envelope = resultText.slice(0, resultText.length - notice.length);
      return DefaultTool.renderDetailedView?.({
        ...props,
        result: `${envelope}${getI18n().t('common:toolDisplay.connectApp.rateLimited')}`,
      });
    },

    getSummaryLine(
      input: Record<string, unknown>,
      result: ToolResultContent,
      isError: boolean
    ): string {
      const resultText = toolResultDisplayText(result) || '';
      return getConnectAppLine({
        classification: classifyConnectAppResult({
          app: getRequestedApp(input),
          resultText,
          isError,
        }),
        resultText,
        isError,
      }).label;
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
