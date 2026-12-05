/**
 * Platform bootstrap layer — OS-specific cleanup and setup.
 *
 * Handles: stale preserved-binary cleanup, system certificates.
 */
import { logException } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';

import { withStartupLatency } from '@/utils/startupLatency';
import { loadSystemCertificates } from '@/utils/systemCertificates';

export async function bootstrapPlatform(): Promise<void> {
  void import('@factory/updater')
    .then(({ cleanupStalePreservedBinaries }) =>
      cleanupStalePreservedBinaries()
    )
    .catch((error) => {
      logException(error, '[bootstrap] cleanupStalePreservedBinaries failed');
    });

  // System certificates
  await withStartupLatency(Metric.CLI_STARTUP_CERTIFICATES_LATENCY, () =>
    loadSystemCertificates()
  );
}
