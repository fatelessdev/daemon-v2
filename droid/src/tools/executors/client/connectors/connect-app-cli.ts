import { z } from 'zod';

import { ToolExecutionErrorType } from '@factory/common/session';
import { connectAppSchema } from '@factory/droid-core/tools/definitions/connectors';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { logWarn } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import { CredentialAvailability } from '@factory/utils/api';
import { normalizeConnectorSlug } from '@factory/utils/connectors';

import { getConnectorApiConfig, getConnectorBackendScope } from '@/api/config';
import { getI18n } from '@/i18n';
import { fetchConnectorTools } from '@/tools/executors/client/connectors/client';
import {
  authenticateConnector,
  connectorAttributionOptions,
  throwIfConnectorAbort,
} from '@/tools/executors/client/connectors/connector-call';
import { seedConnectorToolsCache } from '@/tools/executors/client/connectors/connector-tools-selection';
import { ConnectorToolsResponseError } from '@/tools/executors/client/connectors/errors';
import { formatConnectableAppsList } from '@/tools/executors/client/connectors/format';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type { ConnectorTool } from '@factory/common/api/connectors';

function unexpectedResponseFeedback(): DraftToolFeedback<string> {
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType: ToolExecutionErrorType.ExternalAPIError,
    llmError: 'Unexpected response shape from the connectors API.',
    userError: 'Failed to connect app',
  };
}

/**
 * Connect a third-party app: with no `app` it lists every connectable app
 * (untruncated) plus what is already connected; with `app` it asks the
 * connectors backend for that app's connect link via its `authenticate_<slug>`
 * tool and returns the link to share with the user. Pairs with the unified tool
 * gateway, where connected apps' tools become first-class deferred tools.
 */
export class ConnectAppCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: z.infer<typeof connectAppSchema>
  ): AsyncGenerator<DraftToolFeedback<string>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    const { app } = parameters;

    // A dev connector key carries its own credential, and its config reports
    // no availability.
    if (
      (await getConnectorApiConfig().getCredentialAvailability?.()) ===
      CredentialAvailability.Absent
    ) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.EnvironmentStateError,
        llmError:
          'ConnectApp lists and connects apps through the Factory API, which needs a Factory login or FACTORY_API_KEY, and this session has neither.',
        userError: getI18n().t('common:connectApp.needsFactoryLogin'),
      };
      return;
    }

    try {
      if (!app || app.trim().length === 0) {
        let tools: ConnectorTool[];
        let authenticatedTools: ConnectorTool[] | null;
        // The listings go to the backend scope in effect as they dispatch; a
        // hook can move it before the reply lands, so the seed is told this one.
        const backend = getConnectorBackendScope();
        try {
          // Only the unfiltered listing carries the `authenticate_*` connect
          // actions this listing enumerates, but it also advertises capability
          // tools for connectors whose credentials have expired. The
          // authenticated listing is the ground truth for what can actually be
          // called, so both are needed and are fetched together.
          [tools, authenticatedTools] = await Promise.all([
            fetchConnectorTools(false, { signal: dependencies.abortSignal }),
            fetchConnectorTools(true, {
              signal: dependencies.abortSignal,
            }).catch((error: unknown) => {
              // Connectivity stays unknown rather than failing the listing:
              // the unfiltered result still answers "what can I connect?".
              logWarn('[ConnectApp] Failed to fetch authenticated app list', {
                errorMessage:
                  error instanceof Error ? error.message : 'Unknown error',
              });
              return null;
            }),
          ]);
        } catch (error) {
          if (error instanceof ConnectorToolsResponseError) {
            yield unexpectedResponseFeedback();
            return;
          }
          throw error;
        }
        // The listing just told the model which apps are connected and to load
        // their tools with ToolSearch; seed this fresh result into the shared
        // reminder/catalog cache so the unified catalog agrees instead of
        // serving a stale pre-connect entry until its TTL expires. Only the
        // authenticated listing may be seeded: the unfiltered one would
        // register callable-looking tools for unconnected apps into the
        // model's tool catalog.
        if (authenticatedTools !== null) {
          seedConnectorToolsCache(authenticatedTools, backend);
        }
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          ...formatConnectableAppsList(tools, authenticatedTools),
        };
        return;
      }

      const outcome = await authenticateConnector(normalizeConnectorSlug(app), {
        signal: dependencies.abortSignal,
        ...connectorAttributionOptions(dependencies),
      });
      yield outcome.isError
        ? {
            type: DraftToolFeedbackType.Result,
            isError: true,
            errorType: ToolExecutionErrorType.ExternalAPIError,
            llmError: outcome.value,
            userError: 'Failed to connect app',
          }
        : {
            type: DraftToolFeedbackType.Result,
            isError: false,
            value: outcome.value,
          };
    } catch (error) {
      // A user cancellation must surface as a clean abort, not a connectors
      // API failure, matching the abort contract in sibling executors.
      throwIfConnectorAbort(error, dependencies.abortSignal);
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ExternalAPIError,
        llmError: `Error connecting app: ${errorMessage}`,
        userError: 'Failed to connect app',
      };
    }
  }
}
