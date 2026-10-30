import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { logWarn, logInfo } from '@factory/logging';
import { fetchFeatureFlags, getFlag } from '@factory/runtime/feature-flags';
import { isSessionIndexSearchEnabled } from '@factory/runtime/session-index';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import { getRuntimeAuthConfig } from '@/environment';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { getSettingsService } from '@/services/SettingsService';
import { initAgentTelemetry } from '@/telemetry/agent/AgentTelemetry';
import { CustomerEvents } from '@/telemetry/customer/CustomerEvents';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import { CustomerOtelClient } from '@/telemetry/customer/CustomerOtelClient';
import { startCustomerOtelEventSubscriber } from '@/telemetry/customer/CustomerOtelEventSubscriber';
import { collectAndEmitRepoMetadata } from '@/telemetry/customer/repoMetadata';
import { GENAI_METER_NAME } from '@/telemetry/genai/constants';
import { GenAiMetrics } from '@/telemetry/genai/GenAiMetrics';
import { startProductMetricsAggregation } from '@/telemetry/product/productMetrics';

/**
 * Shared gate for every CLI Missions entry point: `/missions`, Mission
 * Control, startup tips, Mission Defaults settings, and `droid exec --mission`.
 * A missing or unfetched flag leaves Missions shown.
 */
export function areMissionsHidden(): boolean {
  return getFlag(FactoryFeatureFlags.HideMissions);
}

/** Shared live gate for tool registration and the matching skill variant. */
export function isSearchSessionsToolEnabled(): boolean {
  return (
    getFlag(FactoryFeatureFlags.SearchSessionsTool) === true &&
    isSessionIndexSearchEnabled()
  );
}

/**
 * Initialize OTEL telemetry.
 * Call this after settings initialization: the org-managed telemetry block is
 * read from the already-resolved org settings slice.
 * Enabled in both production and development - separate GCP pipelines exist
 * for each. Set OTEL_CUSTOMER_ENABLED=false to opt out (e.g. in tests or
 * locally) — the explicit opt-out is honored before we force-enable the
 * client, unless the organization has pinned `telemetry.enabled`.
 *
 * Under Airgap Mode init still runs: the client exports to the organization's
 * own collector when one is configured and never builds a Factory-bound leg.
 * Only the feature-flag fetch is skipped, being a Factory API call.
 *
 * Known limitation: the org block is read once, here. A process that starts
 * while logged out has no org settings to read, so it runs on the `OTEL_*`
 * environment for the life of that process; logging in afterwards refreshes
 * settings but nothing re-runs this init. The agent trace's per-write gates
 * would adopt a fresher block if it did (`initAgentTelemetry` re-reads it on
 * every call); the metric pipeline would not — closing that fully means
 * rebuilding the client after `reloadOrgSettings()`, which needs replace
 * paths on `CustomerMetrics` (deliberately initialize-once). The logInfo
 * below is the operator-visible marker of the degraded state.
 *
 * The client and its event subscriber install synchronously so the first
 * turn's events are counted whenever it is submitted. Collection with a cost
 * of its own (repo metadata git subprocesses, the flags refetch behind the
 * second product-metrics pass) waits for `deferCollectionUntil`; the TUI
 * passes its post-input quiet window.
 */
export async function initCustomerTelemetry(
  deferCollectionUntil: Promise<unknown> = Promise.resolve()
): Promise<void> {
  try {
    // Under airgap init proceeds: the client keeps the organization's own
    // collector leg running (its Factory legs are structurally absent), which
    // is the one telemetry surface an airgapped deployment has.
    const airgapEnabled = getRuntimeAuthConfig().airgapEnabled === true;

    const managedTelemetry = getSettingsService().getOrgTelemetrySettings();
    if (managedTelemetry === undefined) {
      logInfo(
        '[initCustomerTelemetry] No org telemetry settings at init (logged out or none configured); running on OTEL_* env and flag defaults for the life of this process'
      );
    }

    // A second call must not build a rival client: `initialize` keeps the one
    // it already has and only calls the factory when there is none. The
    // returned client is the effective one, so the agent trace below cannot
    // end up on a different pipeline than the metrics.
    const client = CustomerMetrics.initialize(
      () => new CustomerOtelClient(managedTelemetry)
    );

    if (managedTelemetry?.enabled === false) {
      logInfo('[initCustomerTelemetry] disabled by org telemetry settings');
      return;
    }

    // The local opt-out only applies when the org has not pinned the switch.
    if (
      managedTelemetry?.enabled === undefined &&
      process.env.OTEL_CUSTOMER_ENABLED === 'false'
    ) {
      logInfo('[initCustomerTelemetry] disabled via OTEL_CUSTOMER_ENABLED');
      return;
    }

    CustomerMetrics.enable();
    logInfo('[initCustomerTelemetry] Enabled');

    // Agent trace (droid.turn / droid.llm_call / droid.tool_execution). Unlike
    // the event subscriber this needs no restart once flags settle: every gate
    // it reads is resolved per span.
    initAgentTelemetry(client, managedTelemetry);

    // GenAI instruments, the customer metric leg's surface under the `genai`
    // format. The instrumentation points in the agent trace call them
    // unconditionally, so this is the only place that decides whether they
    // record: everywhere else the `gen_ai.*` scope is filtered off both legs
    // and the datapoints would reach nobody.
    if (client.hasGenAiMetricLeg()) {
      GenAiMetrics.initialize(client.getMeter(GENAI_METER_NAME));
    }

    // Legacy event emitter, the customer leg's default surface (FAC-21282
    // tracks its retirement). Every emit is a no-op unless the client routed
    // that scope at pipeline construction.
    CustomerEvents.initialize(client, managedTelemetry);

    // Token counter subscriber (plus the legacy event handlers, when the
    // customer leg carries them). Idempotent and gated per turn, so it needs
    // no restart once flags settle.
    startCustomerOtelEventSubscriber({
      emitLegacyEventSpans: client.isLegacyEventSpansActive(),
    });
    // Product metric aggregation resolves its gate at start, so it runs twice:
    // once from the disk-cached flag, once after the remote fetch settles. On
    // cold start getFlag() can still read the compiled default, so an org that
    // enabled the flag only remotely would otherwise never see it. Under
    // airgap the aggregation self-gates and the flag fetch is a Factory API
    // call the airgap gate would block, so the doomed attempt is skipped
    // instead of logging a blocked-request warning.
    void startProductMetricsAggregation();
    if (!airgapEnabled) {
      void deferCollectionUntil
        .then(() => fetchFeatureFlags())
        .catch((error: unknown) => {
          logWarn('[initCustomerTelemetry] failed to fetch feature flags', {
            reason: getErrorKind(error),
          });
        })
        .finally(() => {
          void startProductMetricsAggregation();
        });
    }

    // Collect and emit repo metadata in background (non-blocking). Skipped
    // when the pipeline stayed off (airgap without a distinct customer sink):
    // the collection walks the repo with git subprocesses, and every
    // datapoint it emits would land in a null meter.
    if (client.isEnabled()) {
      void deferCollectionUntil
        .then(() => collectAndEmitRepoMetadata(getAgentWorkingDirectory()))
        .catch(() => {
          // Errors are already logged in collectAndEmitRepoMetadata
        });
    }
  } catch (error) {
    logWarn('[initCustomerTelemetry] failed to initialize customer OTEL', {
      cause: error,
    });
  }
}

/**
 * Initialize the subagents remote execution flag.
 * Sets the flag immediately from disk cache (synchronous), then kicks off
 * an async remote fetch to update for the current session. When the fetched
 * value differs from the cached one, `onChanged` fires so callers can
 * reconcile everything derived from the flag (tool registration) from the
 * new value instead of serving a mixed toolset.
 */
export function initSubagentsRemoteExecutionFlag(
  onChanged?: (enabled: boolean) => void,
  flagsReady: Promise<unknown> = fetchFeatureFlags()
): void {
  getExecRuntimeConfig().setSubagentsRemoteExecutionEnabled(
    getFlag(FactoryFeatureFlags.SubagentsRemoteExecution)
  );

  // Fetch remote flags and update (non-blocking)
  flagsReady
    .then(() => {
      const enabled = getFlag(FactoryFeatureFlags.SubagentsRemoteExecution);
      const changed =
        getExecRuntimeConfig().isSubagentsRemoteExecutionEnabled() !== enabled;
      getExecRuntimeConfig().setSubagentsRemoteExecutionEnabled(enabled);
      if (changed) {
        onChanged?.(enabled);
      }
    })
    .catch((error) => {
      logWarn(
        '[initSubagentsRemoteExecutionFlag] failed to fetch remote flag',
        { cause: error }
      );
    });
}
