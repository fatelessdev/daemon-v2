import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';

import { getCustomerPremOrigin } from '@factory/runtime/auth';
import {
  DiagnosticStatus,
  type DiagnosticContext,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';

import { Env } from '@/entrypoints/bootstrap/effect/services';
import { JSON_OBJECT_SCHEMA } from '@/entrypoints/doctor/checks/schemas';
import { DoctorCategory } from '@/entrypoints/doctor/enums';
import { failAfter, toMillis } from '@/entrypoints/doctor/probe';
import {
  FactoryBackend,
  ManagedLlmAccess,
} from '@/entrypoints/doctor/services';

interface StartupDependency {
  readonly id: string;
  readonly label: string;
  readonly endpoint: string;
}

const STARTUP_DEPENDENCIES: readonly StartupDependency[] = [
  {
    id: 'startup.whoami',
    label: 'Authenticated user API',
    endpoint: '/api/cli/whoami',
  },
  {
    id: 'startup.org',
    label: 'Authenticated organization API',
    endpoint: '/api/cli/org',
  },
  {
    id: 'startup.flags',
    label: 'Feature flags API',
    endpoint: '/api/feature-flags',
  },
  {
    id: 'startup.billing',
    label: 'Billing limits API',
    endpoint: '/api/billing/limits',
  },
];

type StartupPhase = 'credentials' | 'request' | 'body';

function baseResult(dependency: StartupDependency) {
  return {
    id: dependency.id,
    label: dependency.label,
    category: DoctorCategory.Connectivity,
  };
}

function timedOutResult(
  dependency: StartupDependency,
  phase: StartupPhase,
  timeoutMs: number
): DiagnosticResult {
  return {
    ...baseResult(dependency),
    status: DiagnosticStatus.Fail,
    detail: `GET ${dependency.endpoint}: timed out during ${phase} after ${timeoutMs}ms`,
    remediation:
      'This dependency is used before inference. Share the last phase with Factory support; a passing LLM probe does not test this path.',
  };
}

// Fetch and parser errors can embed proxy URLs, tokens, or response content,
// so only the phase is reported.
function failedResult(
  dependency: StartupDependency,
  phase: StartupPhase
): DiagnosticResult {
  return {
    ...baseResult(dependency),
    status: DiagnosticStatus.Fail,
    detail: `GET ${dependency.endpoint}: failed during ${phase}`,
    remediation:
      'Compare the authentication and connectivity checks, then share this report with Factory support.',
  };
}

/**
 * Reads one authenticated startup dependency, bounding the request and the
 * body read together. The response contents never reach the report.
 */
const probeStartupDependency = Effect.fnUntraced(function* (
  dependency: StartupDependency,
  headers: Record<string, string>,
  timeoutMs: number
) {
  const backend = yield* FactoryBackend;
  let phase: StartupPhase = 'request';
  const read = Effect.scoped(
    Effect.gen(function* () {
      const response = yield* backend.get(dependency.endpoint, headers);
      if (response.status < 200 || response.status >= 300) {
        return {
          ...baseResult(dependency),
          status: DiagnosticStatus.Fail,
          detail: `GET ${dependency.endpoint}: HTTP ${response.status}`,
          remediation:
            'Share this status with Factory support. API policy, authentication, service errors, or intermediary responses require different fixes.',
        } satisfies DiagnosticResult;
      }
      phase = 'body';
      if (!response.contentType?.toLowerCase().includes('application/json')) {
        return {
          ...baseResult(dependency),
          status: DiagnosticStatus.Fail,
          detail: `GET ${dependency.endpoint}: expected a JSON response`,
          remediation:
            'An intermediary may have replaced the API response. Share the report with Factory support; do not send the response body.',
        } satisfies DiagnosticResult;
      }
      const parsed = JSON_OBJECT_SCHEMA.safeParse(yield* response.json);
      return {
        ...baseResult(dependency),
        status: parsed.success ? DiagnosticStatus.Pass : DiagnosticStatus.Fail,
        detail: parsed.success
          ? `GET ${dependency.endpoint}: HTTP ${response.status}, JSON object received (reachability only)`
          : `GET ${dependency.endpoint}: unexpected JSON response shape`,
      } satisfies DiagnosticResult;
    })
  );
  const [elapsed, result] = yield* Effect.timed(
    read.pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () =>
          Effect.succeed(timedOutResult(dependency, phase, timeoutMs)),
      }),
      Effect.catch(() => Effect.succeed(failedResult(dependency, phase)))
    )
  );
  return { ...result, durationMs: toMillis(elapsed) };
});

/**
 * Exercises authenticated dependencies that a direct LLM request bypasses.
 * Credentials load once, before any request, because a token refresh must
 * not race itself; the requests then run concurrently.
 */
export const runStartupDependencyChecks = Effect.fn(
  'runStartupDependencyChecks'
)(function* (ctx: DiagnosticContext) {
  const config = yield* (yield* Env).authConfig;
  if (getCustomerPremOrigin(config)) {
    return STARTUP_DEPENDENCIES.map((dependency): DiagnosticResult => ({
      ...baseResult(dependency),
      status: DiagnosticStatus.Skip,
      detail:
        'Factory-hosted startup endpoints do not apply to a customer deployment.',
    }));
  }
  const llm = yield* ManagedLlmAccess;
  const [credentialsElapsed, credentials] = yield* Effect.timed(
    llm.authHeaders.pipe(
      failAfter(ctx.timeoutMs, 'credentials'),
      Effect.match({
        onSuccess: (headers) => ({ kind: 'loaded' as const, headers }),
        onFailure: (error) =>
          error._tag === 'ProbeTimeout'
            ? { kind: 'timed-out' as const }
            : { kind: 'failed' as const },
      })
    )
  );
  const credentialsMs = toMillis(credentialsElapsed);

  if (credentials.kind !== 'loaded') {
    return STARTUP_DEPENDENCIES.map((dependency) => ({
      ...(credentials.kind === 'timed-out'
        ? timedOutResult(dependency, 'credentials', ctx.timeoutMs)
        : failedResult(dependency, 'credentials')),
      durationMs: credentialsMs,
    }));
  }
  const { headers } = credentials;
  if (!headers.Authorization) {
    return STARTUP_DEPENDENCIES.map((dependency): DiagnosticResult => ({
      ...baseResult(dependency),
      status: DiagnosticStatus.Skip,
      detail: 'Not logged in; authenticated startup dependency was not tested.',
    }));
  }
  return yield* Effect.forEach(
    STARTUP_DEPENDENCIES,
    (dependency) =>
      dependency.id === 'startup.org' && config.apiKey?.trim()
        ? Effect.succeed<DiagnosticResult>({
            ...baseResult(dependency),
            status: DiagnosticStatus.Skip,
            detail:
              'The organization endpoint requires a WorkOS session and does not accept API keys.',
          })
        : probeStartupDependency(dependency, headers, ctx.timeoutMs),
    { concurrency: 'unbounded' }
  );
});
