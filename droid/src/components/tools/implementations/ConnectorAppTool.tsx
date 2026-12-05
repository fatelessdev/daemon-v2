import { Text } from 'ink';

import {
  connectorDisplayName,
  connectorResultNeedsConnection,
  connectorSlugFromAuthResult,
} from '@factory/utils/connectors';
import { toolResultDisplayText } from '@factory/utils/messages';
import {
  getConnectorToolCallSummary,
  omitConnectorToolCallSummary,
} from '@factory/utils/toolCallSummary';

import { COLORS } from '@/components/chat/themedColors';
import { isHostStoppedResult } from '@/components/toolHeaderState';
import { DefaultTool } from '@/components/tools/implementations/DefaultTool';
import { ToolHeaderRenderMode } from '@/components/tools/registry/enums';
import {
  ToolComponent,
  ToolComponentProps,
} from '@/components/tools/registry/types';
import type { ToolResultContent } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { parseConnectorToolName } from '@/tools/executors/client/connectors/connector-name';

/** What a connected app's tool call (`app__capability`) did. */
enum ConnectorToolOutcome {
  Succeeded = 'Succeeded',
  /** The app must be connected (or reconnected) before the call can run. */
  NeedsConnection = 'NeedsConnection',
  Failed = 'Failed',
  /** The host cancelled the call, or its answer was lost: it never failed. */
  Cancelled = 'Cancelled',
}

/**
 * Classify a connected app's tool result. A not-connected outcome wins over the
 * error flag because it is actionable ("connect Slack") where the raw provider
 * payload is not.
 */
function classifyConnectorToolResult({
  resultText,
  isError,
}: {
  resultText: string;
  isError: boolean;
}): { outcome: ConnectorToolOutcome; connectorSlug?: string } {
  if (connectorResultNeedsConnection(resultText)) {
    return {
      outcome: ConnectorToolOutcome.NeedsConnection,
      connectorSlug: connectorSlugFromAuthResult(resultText),
    };
  }
  if (isHostStoppedResult(resultText, isError)) {
    return { outcome: ConnectorToolOutcome.Cancelled };
  }
  return {
    outcome: isError
      ? ConnectorToolOutcome.Failed
      : ConnectorToolOutcome.Succeeded,
  };
}

/**
 * One generic line for a connected app's tool call ("app__capability"). The
 * header already names the app and capability, and provider payloads (JSON
 * blobs, `reauth_required` dumps) say nothing a reader can act on, so the
 * collapsed row states the outcome and the Ctrl+O detailed transcript keeps
 * the full result.
 */
function createConnectorAppTool(toolName: string): ToolComponent {
  const parsed = parseConnectorToolName(toolName);

  function getConnectorLine(result: ToolResultContent, isError: boolean) {
    const t = getI18n().t;
    const resultText = toolResultDisplayText(result) || '';
    const { outcome, connectorSlug } = classifyConnectorToolResult({
      resultText,
      isError,
    });
    const connector = connectorDisplayName(connectorSlug ?? parsed?.app ?? '');

    const lines: Record<ConnectorToolOutcome, () => string> = {
      [ConnectorToolOutcome.Succeeded]: () =>
        t('common:toolDisplay.connectorTool.completed', {
          defaultValue: 'Completed',
        }),
      [ConnectorToolOutcome.NeedsConnection]: () =>
        t('common:toolDisplay.connectorTool.needsConnection', {
          connector,
          defaultValue: 'Connect {{connector}} to continue',
        }),
      [ConnectorToolOutcome.Failed]: () =>
        t('common:toolDisplay.connectorTool.failed', {
          defaultValue: 'Call failed (press Ctrl+O for details)',
        }),
      [ConnectorToolOutcome.Cancelled]: () => resultText,
    };

    return lines[outcome]();
  }

  return {
    ...DefaultTool,
    suppressDefaultHeaderLabel: true,

    getHeaderLabel(input: Record<string, unknown>): string {
      return getConnectorToolCallSummary(input) ?? '';
    },

    getHeaderParts(
      input: Record<string, unknown>,
      _partsWidth: number,
      renderMode?: ToolHeaderRenderMode
    ) {
      if (renderMode === ToolHeaderRenderMode.Detailed) {
        const connectorInput = omitConnectorToolCallSummary(input);
        return [{ text: JSON.stringify(connectorInput, null, 2) }];
      }

      const summary = getConnectorToolCallSummary(input);
      return summary ? [{ text: summary }] : [];
    },

    renderResult({ result, isError }: ToolComponentProps) {
      if (result === undefined) {
        return null;
      }

      return (
        <Text color={isError === true ? COLORS.error : COLORS.text.muted}>
          ↳ {getConnectorLine(result, isError === true)}
        </Text>
      );
    },

    getSummaryLine(
      _input: Record<string, unknown>,
      result: ToolResultContent,
      isError: boolean
    ): string {
      return getConnectorLine(result, isError);
    },
  };
}

export { createConnectorAppTool };
