import * as Effect from 'effect/Effect';

import {
  DiagnosticStatus,
  type DiagnosticContext,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';

import { DoctorCategory } from '@/entrypoints/doctor/enums';
import {
  describeProbeFailure,
  failAfter,
  withDuration,
} from '@/entrypoints/doctor/probe';
import { NetworkProbe } from '@/entrypoints/doctor/services';

/**
 * The daemon serves clients over an ephemeral localhost TCP port, so a
 * blocked loopback interface (typically endpoint security software) breaks
 * the desktop app and daemon mode even when internet connectivity is fine.
 */
export const runDaemonChecks = Effect.fn('runDaemonChecks')(function* (
  ctx: DiagnosticContext
) {
  const network = yield* NetworkProbe;
  const id = 'daemon.loopback';
  const label = 'Loopback TCP (daemon transport)';
  const result = yield* withDuration(
    network.loopbackEcho.pipe(
      failAfter(ctx.timeoutMs, 'loopback check'),
      Effect.match({
        onSuccess: ({ host, port }): DiagnosticResult => ({
          id,
          category: DoctorCategory.Daemon,
          label,
          status: DiagnosticStatus.Pass,
          detail: `listen + connect + echo OK on ${host}:${port}`,
        }),
        onFailure: (error): DiagnosticResult => ({
          id,
          category: DoctorCategory.Daemon,
          label,
          status: DiagnosticStatus.Fail,
          detail: describeProbeFailure(error),
          remediation:
            'Droid could not open or connect to a localhost TCP port. Endpoint security software may be blocking loopback connections; the desktop app and daemon mode need this to work.',
        }),
      })
    )
  );
  return [result];
});
