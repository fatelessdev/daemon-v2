/**
 * `droid doctor` — connectivity, certificate, proxy, auth, and daemon
 * diagnostics for support and self-service debugging.
 *
 * Output is intentionally English-only (not i18n'd): reports are pasted into
 * support tickets and read by Factory engineers. Every network probe is
 * time-bounded so doctor itself cannot hang on the failures it diagnoses.
 */
import chalk from 'chalk';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Stdio from 'effect/Stdio';
import * as Stream from 'effect/Stream';

import { FactoryRegion } from '@factory/common/shared';
import { MetaError } from '@factory/logging/errors';
import { getWorkOSApiBaseUrl } from '@factory/runtime/auth';
import {
  DiagnosticStatus,
  sanitizeDiagnosticResult,
  skippedDiagnostic,
  summarizeDiagnostics,
  type DiagnosticContext,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';
import { getManagedPremBaseUrl } from '@factory/utils/environment';

import { ConfigDiagnostics } from '@/effect/services';
import { Env } from '@/entrypoints/bootstrap/effect/services';
import { CATEGORY_DEFINITIONS } from '@/entrypoints/doctor/constants';
import {
  DoctorCategory,
  DoctorProbeTargetId,
  FactoryApiReachability,
} from '@/entrypoints/doctor/enums';
import { DoctorLive } from '@/entrypoints/doctor/layers';
import { formatSummary, makeTextReporter } from '@/entrypoints/doctor/report';
import { DoctorChecks, DoctorHost } from '@/entrypoints/doctor/services';
import type {
  CategoryReport,
  DoctorOptions,
  DoctorReporter,
} from '@/entrypoints/doctor/types';

const DEFAULT_TIMEOUT_MS = 10_000;
/** The exec probe covers worker startup and a whole agent turn. */
const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
/**
 * A stdio MCP server can download its package on first start. The check
 * reserves part of its budget for stdio cleanup, which leaves 30s for the
 * whole connection, including any `server/discover` probe.
 */
const DEFAULT_MCP_TIMEOUT_MS = 36_000;
/**
 * Categories that read or refresh shared credentials run in one lane. Auth
 * reads the Factory API reachability that connectivity found. The exec
 * worker reads the same credential store from a separate process.
 */
const CREDENTIAL_LANE: readonly DoctorCategory[] = [
  DoctorCategory.Connectivity,
  DoctorCategory.Auth,
  DoctorCategory.Inference,
  DoctorCategory.CustomModels,
  DoctorCategory.Updates,
  DoctorCategory.Exec,
];

function categoryTitle(category: DoctorCategory): string {
  return (
    CATEGORY_DEFINITIONS.find((entry) => entry.category === category)?.title ??
    category
  );
}

function crashedCategoryResult(
  category: DoctorCategory,
  defect: unknown
): DiagnosticResult {
  return {
    id: `${category}.crashed`,
    category,
    label: `${categoryTitle(category)} checks`,
    status: DiagnosticStatus.Fail,
    detail: `the checks stopped with an unexpected error: ${defect instanceof Error ? defect.message : String(defect)}`,
    remediation:
      'This is a doctor bug, not a problem with your setup. Include this report when you contact support.',
  };
}

/** The opt-in result a default run reports in place of running the category. */
function notRunByDefaultResult(category: DoctorCategory): DiagnosticResult {
  const definition = CATEGORY_DEFINITIONS.find(
    (entry) => entry.category === category
  );
  const title = definition?.title ?? category;
  return skippedDiagnostic({
    id: `${category}.opt-in`,
    category,
    label: `${title} checks`,
    detail: `not run by default because ${definition?.costReason ?? 'it is opt-in'}. Run \`droid doctor --checks ${definition?.name ?? category}\` to include it, or \`droid doctor --checks all\` to run all checks.`,
  });
}

/**
 * The categories to report, and which of them a default run only lists as
 * opt-in instead of running.
 */
function selectCategories(options: DoctorOptions): {
  categories: Set<DoctorCategory>;
  notRun: Set<DoctorCategory>;
} {
  const all = CATEGORY_DEFINITIONS.map((entry) => entry.category);
  if (options.all) {
    return { categories: new Set(all), notRun: new Set() };
  }
  const flagged = new Set([
    ...(options.checks ?? []),
    ...CATEGORY_DEFINITIONS.filter(
      (entry) => entry.option && options[entry.option]
    ).map((entry) => entry.category),
  ]);
  if (flagged.size === 0) {
    return {
      categories: new Set(all),
      notRun: new Set(
        CATEGORY_DEFINITIONS.filter((entry) => entry.costReason).map(
          (entry) => entry.category
        )
      ),
    };
  }
  // Environment info is cheap and contextualizes every report.
  flagged.add(DoctorCategory.Environment);
  return { categories: flagged, notRun: new Set() };
}

export const buildProbeTargets = Effect.fnUntraced(function* () {
  const { get, authConfig } = yield* Env;
  const env = yield* get;
  const workosApiBaseUrl = getWorkOSApiBaseUrl(yield* authConfig);
  return [
    {
      id: DoctorProbeTargetId.FactoryApi,
      name: 'Factory API',
      url: new URL('/api/cli/whoami', env.apiBaseUrl),
    },
    {
      id: DoctorProbeTargetId.FactoryApiEu,
      name: 'Factory EU API',
      url: new URL('/api/cli/whoami', env.apiBaseUrlEu),
    },
    {
      id: DoctorProbeTargetId.FactoryPrem,
      name: 'Factory Prem',
      url: new URL(
        '/api/external/health/live',
        getManagedPremBaseUrl(env.deploymentEnv, FactoryRegion.Global)
      ),
    },
    {
      id: DoctorProbeTargetId.FactoryPremEu,
      name: 'Factory EU Prem',
      url: new URL(
        '/api/external/health/live',
        getManagedPremBaseUrl(env.deploymentEnv, FactoryRegion.Eu)
      ),
    },
    {
      id: DoctorProbeTargetId.FactoryApp,
      name: 'Factory app',
      url: new URL(env.appBaseUrl),
    },
    {
      id: DoctorProbeTargetId.FactoryDownloads,
      name: 'Factory downloads',
      url: new URL('/factory-cli/LATEST', env.publicDownloadsBaseUrl),
    },
    {
      id: DoctorProbeTargetId.FactoryTelemetry,
      name: 'Factory telemetry',
      url: new URL(env.telemetryIngestBaseUrl),
    },
    {
      id: DoctorProbeTargetId.Workos,
      name: 'WorkOS (login)',
      url: new URL(workosApiBaseUrl),
    },
  ];
});

/**
 * Runs the selected categories concurrently and returns their results in
 * report order. The categories in CREDENTIAL_LANE run in sequence instead.
 */
export const collectResults = Effect.fnUntraced(function* <R = never>(
  options: DoctorOptions,
  ctx: DiagnosticContext,
  reporter?: DoctorReporter<R>
) {
  const checks = yield* DoctorChecks;
  const configDiagnostics = yield* ConfigDiagnostics;
  const env = yield* Env;
  const { categories, notRun } = selectCategories(options);
  const airgapEnabled = (yield* env.authConfig).airgapEnabled === true;

  const resultsOnly = (
    effect: Effect.Effect<DiagnosticResult[]>
  ): Effect.Effect<CategoryReport> =>
    Effect.map(effect, (results) => ({ results }));

  const collectCategory = (
    category: DoctorCategory,
    factoryApiReachability: FactoryApiReachability
  ): Effect.Effect<CategoryReport> => {
    if (notRun.has(category)) {
      return Effect.succeed({ results: [notRunByDefaultResult(category)] });
    }
    switch (category) {
      case DoctorCategory.Configuration:
        return resultsOnly(configDiagnostics.collect);
      case DoctorCategory.Environment:
        return resultsOnly(checks.environment);
      case DoctorCategory.System:
        return resultsOnly(checks.system(ctx));
      case DoctorCategory.Updates:
        return resultsOnly(checks.updates(ctx));
      case DoctorCategory.CustomModels:
        return resultsOnly(checks.customModels(ctx));
      case DoctorCategory.Proxy:
        return resultsOnly(checks.proxy);
      case DoctorCategory.Certificates:
        return resultsOnly(checks.certificates);
      case DoctorCategory.Connectivity: {
        if (airgapEnabled) {
          return Effect.succeed({
            results: [
              skippedDiagnostic({
                id: 'connectivity.hosted',
                category: DoctorCategory.Connectivity,
                label: 'Hosted connectivity',
                detail: 'Skipped because Airgap Mode forbids hosted requests.',
              }),
            ],
          });
        }
        return Effect.gen(function* () {
          const targets = yield* buildProbeTargets().pipe(
            Effect.provideService(Env, env)
          );
          const [connectivityReport, startupResults] = yield* Effect.all(
            [checks.connectivity(targets, ctx), checks.startup(ctx)],
            { concurrency: 'unbounded' }
          );
          return {
            results: [...connectivityReport.results, ...startupResults],
            factoryApiReachability: connectivityReport.factoryApiReachability,
          };
        });
      }
      case DoctorCategory.Auth: {
        if (airgapEnabled) {
          return Effect.succeed({
            results: [
              skippedDiagnostic({
                id: 'auth.hosted',
                category: DoctorCategory.Auth,
                label: 'Hosted authentication',
                detail: 'Skipped because Airgap Mode forbids hosted requests.',
              }),
            ],
          });
        }
        return resultsOnly(checks.auth(ctx, factoryApiReachability));
      }
      case DoctorCategory.Daemon:
        return resultsOnly(checks.daemon(ctx));
      case DoctorCategory.Inference: {
        if (airgapEnabled) {
          return Effect.succeed({
            results: [
              skippedDiagnostic({
                id: 'inference.hosted',
                category: DoctorCategory.Inference,
                label: 'Managed LLM streaming',
                detail: 'Skipped because Airgap Mode forbids hosted requests.',
              }),
            ],
          });
        }
        return resultsOnly(checks.streaming(ctx));
      }
      case DoctorCategory.Mcp:
        return resultsOnly(
          checks.mcp({
            ...ctx,
            timeoutMs: options.timeout ?? DEFAULT_MCP_TIMEOUT_MS,
          })
        );
      case DoctorCategory.Exec: {
        if (airgapEnabled) {
          return Effect.succeed({
            results: [
              skippedDiagnostic({
                id: 'exec.worker',
                category: DoctorCategory.Exec,
                label: 'Exec full turn (Haiku)',
                detail:
                  'Skipped because Airgap Mode forbids the hosted Haiku probe.',
              }),
            ],
          });
        }
        return resultsOnly(
          checks.exec({
            ...ctx,
            timeoutMs: options.timeout ?? DEFAULT_EXEC_TIMEOUT_MS,
          })
        );
      }
      default:
        return Effect.die(new MetaError('Unsupported doctor category'));
    }
  };

  const runCategory = Effect.fnUntraced(function* (
    category: DoctorCategory,
    factoryApiReachability: FactoryApiReachability = FactoryApiReachability.Unknown
  ) {
    if (reporter) yield* reporter.onCategoryStart(category);
    // A thrown check is a doctor bug; report it as a failed category so the
    // other categories still run.
    const report = yield* collectCategory(
      category,
      factoryApiReachability
    ).pipe(
      Effect.catchDefect((defect) =>
        Effect.succeed<CategoryReport>({
          results: [crashedCategoryResult(category, defect)],
        })
      )
    );
    const results = report.results.map(sanitizeDiagnosticResult);
    if (reporter) yield* reporter.onResults(category, results);
    return { ...report, results };
  });

  const selected = CATEGORY_DEFINITIONS.map(({ category }) => category).filter(
    (category) => categories.has(category)
  );
  // Each lane runs its categories in order and the lanes run concurrently.
  const credentialLane = selected.filter((category) =>
    CREDENTIAL_LANE.includes(category)
  );
  const lanes = [
    ...(credentialLane.length > 0 ? [credentialLane] : []),
    ...selected
      .filter((category) => !CREDENTIAL_LANE.includes(category))
      .map((category) => [category]),
  ];

  const runLane = Effect.fnUntraced(function* (
    lane: readonly DoctorCategory[]
  ) {
    const reports: Array<readonly [DoctorCategory, DiagnosticResult[]]> = [];
    let factoryApiReachability = FactoryApiReachability.Unknown;
    for (const category of lane) {
      const report: CategoryReport = yield* runCategory(
        category,
        factoryApiReachability
      );
      factoryApiReachability =
        report.factoryApiReachability ?? factoryApiReachability;
      reports.push([category, report.results]);
    }
    return reports;
  });

  if (reporter) yield* reporter.onPlan(selected);
  const resultsByCategory = new Map(
    (yield* Effect.forEach(lanes, runLane, { concurrency: 'unbounded' })).flat()
  );
  return selected.flatMap((category) => resultsByCategory.get(category) ?? []);
});

/**
 * Runs the selected diagnostics and writes the report. Succeeds with `true`
 * when no check failed.
 */
export const doctorProgram = Effect.fn('doctorProgram')(function* (
  options: DoctorOptions
) {
  const stdio = yield* Stdio.Stdio;
  const writeLines = (lines: readonly string[]) =>
    Stream.fromIterable(lines.map((line) => `${line}\n`)).pipe(
      Stream.run(stdio.stdout()),
      Effect.orDie
    );
  const timeoutMs = options.timeout ?? DEFAULT_TIMEOUT_MS;
  const ctx: DiagnosticContext = { timeoutMs };

  if (options.json) {
    const results = yield* collectResults(options, ctx);
    const failed = results.some(
      (result) => result.status === DiagnosticStatus.Fail
    );
    const generatedAt = yield* DateTime.now;
    yield* writeLines([
      JSON.stringify(
        {
          generatedAt: DateTime.formatIso(generatedAt),
          timeoutMs,
          ok: !failed,
          results,
        },
        null,
        2
      ),
    ]);
    return !failed;
  }

  yield* writeLines([
    chalk.bold('droid doctor'),
    chalk.dim(`Running diagnostics (per-probe timeout ${timeoutMs}ms)...`),
  ]);
  // Redrawing the progress rows needs cursor control, which a pipe, a file,
  // or a dumb terminal does not have.
  const live =
    (yield* stdio.stdoutIsTerminal) &&
    (yield* (yield* DoctorHost).env).TERM !== 'dumb';
  const results = yield* Effect.scoped(
    Effect.flatMap(
      makeTextReporter({
        live,
        verbose: options.verbose === true,
        categoryTitle,
      }),
      (reporter) => collectResults(options, ctx, reporter)
    )
  );

  yield* writeLines(formatSummary(results));
  return summarizeDiagnostics(results).fail === 0;
});

/** The doctor program with its live services. It needs Env and Certs from the lightweight graph. */
export function runDoctor(options: DoctorOptions) {
  return doctorProgram(options).pipe(Effect.provide(DoctorLive));
}
