import path from 'path';

import * as Effect from 'effect/Effect';

import {
  DiagnosticStatus,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';

import { Env } from '@/entrypoints/bootstrap/effect/services';
import { DoctorCategory } from '@/entrypoints/doctor/enums';
import { DoctorHost } from '@/entrypoints/doctor/services';

export const runEnvironmentChecks = Effect.fn('runEnvironmentChecks')(
  function* () {
    const env = yield* (yield* Env).get;
    const host = yield* (yield* DoctorHost).info;
    const result: DiagnosticResult = {
      id: 'env.info',
      category: DoctorCategory.Environment,
      label: 'Droid environment',
      status: DiagnosticStatus.Pass,
      detail: `v${host.cliVersion} on ${host.platform} ${host.arch} (${host.runtime})`,
      data: {
        cliVersion: host.cliVersion,
        platform: `${host.platform} ${host.arch}`,
        osRelease: host.osRelease,
        runtime: host.runtime,
        deploymentEnv: env.deploymentEnv,
        apiBaseUrl: env.apiBaseUrl,
        appBaseUrl: env.appBaseUrl,
        factoryDir: host.factoryDir,
        logsDir: path.join(host.factoryDir, 'logs'),
      },
    };
    return [result];
  }
);
