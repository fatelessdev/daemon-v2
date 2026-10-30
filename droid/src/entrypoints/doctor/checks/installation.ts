import path from 'path';

import * as Effect from 'effect/Effect';
import * as Match from 'effect/Match';
import * as Predicate from 'effect/Predicate';
import * as Result from 'effect/Result';
import { gt, valid } from 'semver';

import { logWarn } from '@factory/logging';
import {
  DroidCommandSource,
  type ResolvedDroidCommand,
} from '@factory/runtime/cli';
import {
  DiagnosticStatus,
  sanitizeDiagnosticText,
  type DiagnosticContext,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';
import { tryScrubSecrets } from '@factory/utils/secretScrubber';

import { Env } from '@/entrypoints/bootstrap/effect/services';
import { BreadcrumbSchema } from '@/entrypoints/doctor/checks/schemas';
import {
  AUTO_UPDATE_STATUS_TIMEOUT_MS,
  SELF_LAUNCH_FIRST_RUN_WARN_MS,
  SELF_LAUNCH_SECOND_RUN_WARN_MS,
} from '@/entrypoints/doctor/constants';
import { DoctorCategory } from '@/entrypoints/doctor/enums';
import { ProbeTimeout } from '@/entrypoints/doctor/errors';
import {
  errorCode,
  failAfter,
  toMillis,
  withDuration,
} from '@/entrypoints/doctor/probe';
import {
  DoctorHost,
  ExecWorker,
  InstallationProbe,
  CustomModelProbe,
  UpdatePolicyProbe,
} from '@/entrypoints/doctor/services';
import { AutoUpdateReason } from '@/services/update/enums';
import type { AutoUpdateStatus } from '@/services/update/types';

const LOW_DISK_BYTES = 1024 * 1024 * 1024;

function result(
  category: DoctorCategory,
  id: string,
  label: string,
  status: DiagnosticStatus,
  detail: string
): DiagnosticResult {
  return { category, id, label, status, detail };
}

/**
 * Runs a check under the doctor deadline and turns any failure into its
 * result row. Failures reveal codes only, never provider responses,
 * commands, or credentials.
 */
function runBoundedCheck<R>(
  ctx: DiagnosticContext,
  category: DoctorCategory,
  id: string,
  label: string,
  operation: Effect.Effect<DiagnosticResult, unknown, R>,
  failureStatus: DiagnosticStatus = DiagnosticStatus.Warn
) {
  return operation.pipe(
    failAfter(ctx.timeoutMs, label),
    Effect.catch((cause) =>
      Effect.succeed(
        result(
          category,
          id,
          label,
          failureStatus,
          cause instanceof ProbeTimeout
            ? `Timed out after ${ctx.timeoutMs}ms.`
            : `Check failed${errorCode(cause) ? ` (${errorCode(cause)})` : ''}. Check the configuration, permissions, and connectivity.`
        )
      )
    ),
    withDuration
  );
}

const SELF_LAUNCH_ID = 'system.self-launch';
const SELF_LAUNCH_LABEL = 'Self-launch';

const DROID_SOURCE_LABELS: Record<DroidCommandSource, string> = {
  [DroidCommandSource.Override]: 'FACTORY_DROID_BINARY',
  [DroidCommandSource.RunningBinary]: 'running binary',
  [DroidCommandSource.DevSource]: 'dev source',
  [DroidCommandSource.Path]:
    'droid on PATH (running binary is not named droid)',
};

/** One `droid --version` run, as the self-launch check saw it. */
type SelfLaunchRun =
  | { outcome: 'ok'; durationMs: number; stdout: string }
  | { outcome: 'spawn-error'; durationMs: number; code?: string }
  | { outcome: 'exit'; durationMs: number; exitCode: number }
  | { outcome: 'signal'; durationMs: number; signal: string }
  | { outcome: 'timeout'; durationMs: number };

type FailedSelfLaunchRun = Exclude<SelfLaunchRun, { outcome: 'ok' }>;

function formatLaunchMs(ms: number): string {
  if (ms < 1000) return `${ms} ms`;

  return `${(ms / 1000).toFixed(1)} s`;
}

function formatLimit(ms: number): string {
  return `${Number((ms / 1000).toFixed(1))} s`;
}

/**
 * Classifies a failed run. A run we killed (our timeout, or the doctor
 * deadline) is a timeout; any other signal means something else killed it.
 */
function failedRun(cause: unknown, durationMs: number): FailedSelfLaunchRun {
  if (
    cause instanceof ProbeTimeout ||
    (Predicate.hasProperty(cause, 'killed') && cause.killed === true)
  ) {
    return { outcome: 'timeout', durationMs };
  }

  if (
    Predicate.hasProperty(cause, 'signal') &&
    Predicate.isString(cause.signal)
  ) {
    return { outcome: 'signal', durationMs, signal: cause.signal };
  }

  if (Predicate.hasProperty(cause, 'code') && Predicate.isNumber(cause.code)) {
    return { outcome: 'exit', durationMs, exitCode: cause.code };
  }

  return { outcome: 'spawn-error', durationMs, code: errorCode(cause) };
}

function describeFailedRun(
  run: FailedSelfLaunchRun,
  timeoutMs: number
): string {
  switch (run.outcome) {
    case 'spawn-error':
      return run.code === undefined
        ? 'could not start'
        : `could not start: ${run.code}`;
    case 'exit':
      return `exit code ${run.exitCode}`;
    case 'signal':
      return `killed by ${run.signal}`;
    case 'timeout':
      return `timed out after ${formatLimit(timeoutMs)}`;
    default:
      return run satisfies never;
  }
}

function overrideNote(override: ResolvedDroidCommand['override']) {
  if (override === undefined) return undefined;

  if (override.exists) return `FACTORY_DROID_BINARY=${override.path}`;

  return `FACTORY_DROID_BINARY=${override.path} is missing, ignored`;
}

function overrideRow(override: ResolvedDroidCommand['override']): string {
  if (override === undefined) return 'not set';

  if (override.exists) return override.path;

  return `${override.path} (missing, ignored)`;
}

/** A started binary's version, when it is a release that differs from doctor's. */
function mismatchedVersion(
  version: string | undefined,
  doctorVersion: string
): string | undefined {
  if (
    version === undefined ||
    !valid(version) ||
    !valid(doctorVersion) ||
    version === doctorVersion
  ) {
    return undefined;
  }

  return `${version} (doctor is ${doctorVersion})`;
}

/**
 * Starts the droid that exec, subagents and the daemon start, twice, with
 * `--version`. Each run has its own limit so a slow first run is reported
 * instead of cut short.
 */
const selfLaunchCheck = Effect.fn('selfLaunchCheck')(function* (
  ctx: DiagnosticContext,
  doctorVersion: string
) {
  const probe = yield* InstallationProbe;
  const droid = yield* (yield* ExecWorker).command;
  const binary = droid.command.execPath;
  const args = [...droid.command.prefixArgs, '--version'];

  const launch = Effect.timed(
    Effect.suspend(() =>
      probe.command(binary, args, { timeoutMs: ctx.timeoutMs })
    ).pipe(failAfter(ctx.timeoutMs, SELF_LAUNCH_LABEL), Effect.result)
  ).pipe(
    Effect.map(([elapsed, outcome]): SelfLaunchRun => {
      const durationMs = toMillis(elapsed);

      if (Result.isFailure(outcome))
        return failedRun(outcome.failure, durationMs);

      return { outcome: 'ok', durationMs, stdout: outcome.success };
    })
  );

  const first = yield* launch;
  const version =
    first.outcome === 'ok'
      ? sanitizeDiagnosticText(first.stdout.split(/\r?\n/)[0] ?? '').slice(
          0,
          64
        ) || undefined
      : undefined;
  const mismatch = mismatchedVersion(version, doctorVersion);
  const versionNote =
    mismatch === undefined ? undefined : `version ${mismatch}`;
  const report = (
    runs: SelfLaunchRun[],
    status: DiagnosticStatus,
    facts: string
  ): DiagnosticResult => ({
    ...result(
      DoctorCategory.System,
      SELF_LAUNCH_ID,
      SELF_LAUNCH_LABEL,
      // An ignored FACTORY_DROID_BINARY means someone expected a different droid.
      status === DiagnosticStatus.Pass && droid.override?.exists === false
        ? DiagnosticStatus.Warn
        : status,
      [facts, overrideNote(droid.override), versionNote]
        .filter(Predicate.isNotUndefined)
        .join('; ')
    ),
    data: {
      binary: [binary, ...args].join(' '),
      source: DROID_SOURCE_LABELS[droid.source],
      FACTORY_DROID_BINARY: overrideRow(droid.override),
      version: mismatch ?? version ?? 'unknown',
      startMs: runs.map((run) => run.durationMs),
    },
  });

  if (first.outcome !== 'ok') {
    return report(
      [first],
      DiagnosticStatus.Fail,
      describeFailedRun(first, ctx.timeoutMs)
    );
  }

  const second = yield* launch;
  const runs = [first, second];

  if (second.outcome !== 'ok') {
    return report(
      runs,
      DiagnosticStatus.Fail,
      `${formatLaunchMs(first.durationMs)}, then ${describeFailedRun(second, ctx.timeoutMs)}`
    );
  }

  const times = `${formatLaunchMs(first.durationMs)}, then ${formatLaunchMs(second.durationMs)}`;

  if (second.durationMs > SELF_LAUNCH_SECOND_RUN_WARN_MS) {
    return report(runs, DiagnosticStatus.Warn, `slow every start: ${times}`);
  }

  if (first.durationMs > SELF_LAUNCH_FIRST_RUN_WARN_MS) {
    return report(runs, DiagnosticStatus.Warn, `slow first start: ${times}`);
  }

  return report(runs, DiagnosticStatus.Pass, times);
});

export const runSystemChecks = Effect.fn('runSystemChecks')(function* (
  ctx: DiagnosticContext
) {
  const host = yield* (yield* DoctorHost).info;
  const probe = yield* InstallationProbe;
  const category = DoctorCategory.System;
  const check = <R>(
    id: string,
    label: string,
    operation: Effect.Effect<DiagnosticResult, unknown, R>
  ) =>
    runBoundedCheck(
      ctx,
      category,
      id,
      label,
      operation,
      id === 'system.ripgrep' || id === 'system.shell'
        ? DiagnosticStatus.Fail
        : DiagnosticStatus.Warn
    );
  const results = yield* Effect.all(
    [
      check(
        'system.crash',
        'Last crash breadcrumb',
        Effect.gen(function* () {
          const raw = yield* probe.breadcrumb;
          if (raw === undefined)
            return result(
              category,
              'system.crash',
              'Last crash breadcrumb',
              DiagnosticStatus.Pass,
              'No crash breadcrumb exists.'
            );
          const parsed = yield* Effect.try(() =>
            BreadcrumbSchema.parse(JSON.parse(raw))
          );
          const scrubbed = tryScrubSecrets(parsed.message);
          const message = scrubbed.success
            ? sanitizeDiagnosticText(scrubbed.value)
            : '[message omitted: secret scan failed]';
          return result(
            category,
            'system.crash',
            'Last crash breadcrumb',
            DiagnosticStatus.Warn,
            `${parsed.at}: ${message} (historical; not proof of a current failure)`
          );
        })
      ),
      check(
        'system.ripgrep',
        'Ripgrep executable',
        Effect.gen(function* () {
          const file = yield* probe.ripgrepPath;
          const output = yield* probe.command(file, ['--version']);
          const version = output.split(/\r?\n/)[0];
          return result(
            category,
            'system.ripgrep',
            'Ripgrep executable',
            /^ripgrep \d/.test(version ?? '')
              ? DiagnosticStatus.Pass
              : DiagnosticStatus.Fail,
            `${file}: ${version || 'No version output'}`
          );
        })
      ),
      check(
        'system.shell',
        'Execute shell',
        Effect.gen(function* () {
          const shell = yield* probe.shell;
          yield* probe.command(shell.file, shell.args);
          return result(
            category,
            'system.shell',
            'Execute shell',
            DiagnosticStatus.Pass,
            `${shell.file} starts successfully. Profiles and startup scripts were not run.`
          );
        })
      ),
      check(
        'system.disk',
        'Factory disk space',
        Effect.gen(function* () {
          const freeBytes = yield* probe.freeBytes(host.factoryDir);
          return {
            ...result(
              category,
              'system.disk',
              'Factory disk space',
              freeBytes < LOW_DISK_BYTES
                ? DiagnosticStatus.Warn
                : DiagnosticStatus.Pass,
              `${(freeBytes / 1024 ** 3).toFixed(2)} GiB available; warning below 1 GiB.`
            ),
            data: { freeBytes, path: host.factoryDir },
          };
        })
      ),
      ...['', 'logs', 'sessions', 'bin'].map((name) => {
        const directory = path.join(host.factoryDir, name);
        const id = `system.writable.${name || 'factory'}`;
        const label = `Writable ${name || 'Factory'} directory`;
        return check(
          id,
          label,
          probe.writable(directory).pipe(
            Effect.map(() =>
              result(category, id, label, DiagnosticStatus.Pass, directory)
            ),
            Effect.catch((cause) =>
              Effect.succeed(
                result(
                  category,
                  id,
                  label,
                  errorCode(cause) === 'ENOENT' && name !== ''
                    ? DiagnosticStatus.Skip
                    : DiagnosticStatus.Fail,
                  errorCode(cause) === 'ENOENT'
                    ? `${directory} does not exist.`
                    : `Cannot create, write, or remove a temporary file in ${directory}${errorCode(cause) ? ` (${errorCode(cause)})` : ''}.`
                )
              )
            )
          )
        );
      }),
    ],
    { concurrency: 4 }
  );
  const hooks = yield* probe.hooks.pipe(
    failAfter(ctx.timeoutMs, 'Hook configuration'),
    Effect.result
  );
  if (hooks._tag === 'Failure') {
    results.push(
      result(
        category,
        'system.hooks',
        'Hook commands',
        DiagnosticStatus.Warn,
        'Could not read hook configuration.'
      )
    );
  } else if (hooks.success.disabled || hooks.success.records.length === 0) {
    results.push(
      result(
        category,
        'system.hooks',
        'Hook commands',
        DiagnosticStatus.Skip,
        hooks.success.disabled
          ? 'Hooks are disabled.'
          : 'No hooks are configured.'
      )
    );
  } else {
    const hookResults = yield* Effect.forEach(
      hooks.success.records,
      (hook, index) => {
        const id = `system.hook.${index}`;
        const label = `${hook.eventName} hook ${index + 1} (${hook.sourceLabel})`;
        return check(
          id,
          label,
          probe
            .hookExecutable(hook.command)
            .pipe(
              Effect.map((available) =>
                result(
                  category,
                  id,
                  label,
                  available === undefined
                    ? DiagnosticStatus.Skip
                    : available
                      ? DiagnosticStatus.Pass
                      : DiagnosticStatus.Warn,
                  available === undefined
                    ? 'Static resolution is inconclusive for this shell command. No hook was run.'
                    : available
                      ? 'The command executable is available. Arguments and hook behavior were not checked.'
                      : 'The command executable is missing or not executable. No hook was run.'
                )
              )
            )
        );
      },
      { concurrency: 4 }
    );
    results.push(...hookResults);
  }
  // Runs last so the other checks' processes do not skew its timings.
  results.push(yield* withDuration(selfLaunchCheck(ctx, host.cliVersion)));

  return results;
});

const LATEST_RELEASE_LABEL = 'Latest main binary release';

function latestReleaseSkipReason(
  airgapEnabled: boolean | undefined,
  cliVersion: string
): string | undefined {
  if (airgapEnabled) return 'Airgap Mode forbids release requests.';

  if (!valid(cliVersion))
    return 'The installed version is not a release version.';

  return undefined;
}

function latestReleaseResult(
  installedVersion: string,
  latestVersion: string
): DiagnosticResult {
  const data = { installedVersion, latestVersion };
  const detail = `Installed ${installedVersion}; current main binary release ${latestVersion}.`;

  if (latestVersion === installedVersion) {
    return {
      ...result(
        DoctorCategory.Updates,
        'updates.latest',
        LATEST_RELEASE_LABEL,
        DiagnosticStatus.Pass,
        detail
      ),
      data,
    };
  }

  return {
    ...result(
      DoctorCategory.Updates,
      'updates.latest',
      LATEST_RELEASE_LABEL,
      DiagnosticStatus.Warn,
      detail
    ),
    remediation:
      'Use the package manager or installer that installed this executable. The npm release can differ from the main binary release.',
    data,
  };
}

function makeAutoUpdateResult(
  status: AutoUpdateStatus | undefined,
  diagnosticStatus: DiagnosticStatus,
  detail: string,
  remediation?: string
): DiagnosticResult {
  return {
    ...result(
      DoctorCategory.Updates,
      'updates.auto',
      'Auto-update',
      diagnosticStatus,
      detail
    ),
    remediation,
    data:
      status === undefined
        ? undefined
        : { state: status.state, reason: status.reason, source: status.source },
  };
}

/** The status variant a reason fixes, for typing each match arm. */
type AutoUpdateStatusFor<Reason extends AutoUpdateReason> = Extract<
  AutoUpdateStatus,
  { reason: Reason }
>;

const autoUpdateResultByReason = Match.type<AutoUpdateStatus>().pipe(
  Match.discriminatorsExhaustive('reason')({
    [AutoUpdateReason.Allowed]: (
      status: AutoUpdateStatusFor<AutoUpdateReason.Allowed>
    ) => {
      if (status.source.kind === 'env') {
        return makeAutoUpdateResult(
          status,
          DiagnosticStatus.Pass,
          `on (${status.source.variable} overrides a build that disables it)`
        );
      }

      return makeAutoUpdateResult(status, DiagnosticStatus.Pass, 'on');
    },
    [AutoUpdateReason.BuildDisabled]: (
      status: AutoUpdateStatusFor<AutoUpdateReason.BuildDisabled>
    ) =>
      makeAutoUpdateResult(
        status,
        DiagnosticStatus.Warn,
        'off; disabled in this build'
      ),
    [AutoUpdateReason.EnvDisabled]: (
      status: AutoUpdateStatusFor<AutoUpdateReason.EnvDisabled>
    ) => {
      const { setBy, variable, value } = status.source;

      if (setBy) {
        return makeAutoUpdateResult(
          status,
          DiagnosticStatus.Pass,
          `off for this process; the Droid app (${setBy}) manages updates`
        );
      }

      return makeAutoUpdateResult(
        status,
        DiagnosticStatus.Warn,
        `off; forced off by ${variable}=${value}`,
        `Unset ${variable}`
      );
    },
    [AutoUpdateReason.Airgap]: (
      status: AutoUpdateStatusFor<AutoUpdateReason.Airgap>
    ) =>
      makeAutoUpdateResult(
        status,
        DiagnosticStatus.Pass,
        'off; Airgap Mode forbids update downloads'
      ),
    [AutoUpdateReason.OrgDisabled]: (
      status: AutoUpdateStatusFor<AutoUpdateReason.OrgDisabled>
    ) =>
      makeAutoUpdateResult(
        status,
        DiagnosticStatus.Pass,
        "off by your organization's policy"
      ),
    [AutoUpdateReason.UserSettingDisabled]: (
      status: AutoUpdateStatusFor<AutoUpdateReason.UserSettingDisabled>
    ) => {
      const { level, path: settingsPath } = status.source;
      const label = level ? `your ${level} settings` : 'your settings';
      const where = settingsPath ? `${label} (${settingsPath})` : label;

      return makeAutoUpdateResult(
        status,
        DiagnosticStatus.Warn,
        `off; turned off in ${where}`,
        'Remove disableAutoUpdate from your settings file'
      );
    },
    [AutoUpdateReason.LastKnownUnreadable]: (
      status: AutoUpdateStatusFor<AutoUpdateReason.LastKnownUnreadable>
    ) =>
      makeAutoUpdateResult(
        status,
        DiagnosticStatus.Warn,
        `off; the saved organization policy at ${status.source.path} is ${status.source.problem}`,
        'It is rewritten on the next signed-in launch'
      ),
    [AutoUpdateReason.OrgPolicyPending]: (
      status: AutoUpdateStatusFor<AutoUpdateReason.OrgPolicyPending>
    ) =>
      makeAutoUpdateResult(
        status,
        DiagnosticStatus.Warn,
        "Organization policy not loaded yet; can't tell"
      ),
  })
);

const AUTO_UPDATE_BEHIND_REMEDIATION =
  'Run `droid update` to install it now, or restart `droid` so auto-update applies it. If it keeps failing, check ~/.factory/logs.';

/** The versions from the `updates.latest` result, when the binary is behind. */
function behindRelease(
  latest: DiagnosticResult
): { installedVersion: string; latestVersion: string } | undefined {
  const installedVersion = latest.data?.installedVersion;
  const latestVersion = latest.data?.latestVersion;

  if (
    !Predicate.isString(installedVersion) ||
    !Predicate.isString(latestVersion) ||
    !valid(installedVersion) ||
    !valid(latestVersion)
  ) {
    return undefined;
  }

  if (!gt(latestVersion, installedVersion)) return undefined;

  return { installedVersion, latestVersion };
}

/**
 * Maps the updater's own auto-update decision to the `updates.auto` result.
 * Only an `on` decision gets the update hint, so the doctor never suggests
 * working around an organization, environment, or settings disable.
 */
export function autoUpdateResult(
  status: AutoUpdateStatus,
  latest: DiagnosticResult
): DiagnosticResult {
  const behind = behindRelease(latest);

  if (status.reason === AutoUpdateReason.Allowed && behind !== undefined) {
    return makeAutoUpdateResult(
      status,
      DiagnosticStatus.Warn,
      `on, but installed ${behind.installedVersion} is behind ${behind.latestVersion}; an update may be pending or failing`,
      AUTO_UPDATE_BEHIND_REMEDIATION
    );
  }

  return autoUpdateResultByReason(status);
}

/**
 * Bounds one step of the auto-update check and narrows its failure to the row
 * detail, logging the cause first. The detail names only a timeout or an errno
 * code, never the error message.
 */
function autoUpdateStep<A, E extends { readonly cause: unknown }>(
  step: Effect.Effect<A, E>,
  timeoutMs: number,
  failure: string
) {
  return step.pipe(
    failAfter(timeoutMs, failure),
    Effect.tapError((cause) =>
      Effect.sync(() =>
        logWarn('[doctor] Auto-update check step failed', {
          operation: failure,
          cause,
        })
      )
    ),
    Effect.mapError((cause) => {
      if (cause instanceof ProbeTimeout) {
        return `${failure}: timed out after ${cause.timeoutMs}ms`;
      }

      const code = errorCode(cause.cause);

      return code ? `${failure}: ${code}` : failure;
    })
  );
}

const autoUpdateCheck = Effect.fn('autoUpdateCheck')(function* (
  ctx: DiagnosticContext,
  latest: DiagnosticResult
) {
  const policy = yield* UpdatePolicyProbe;

  return yield* autoUpdateStep(
    policy.initializeSettings,
    ctx.timeoutMs,
    'Could not load settings'
  ).pipe(
    Effect.andThen(
      autoUpdateStep(
        policy.status,
        AUTO_UPDATE_STATUS_TIMEOUT_MS,
        'Could not read auto-update policy'
      )
    ),
    Effect.match({
      onFailure: (detail) =>
        makeAutoUpdateResult(undefined, DiagnosticStatus.Warn, detail),
      onSuccess: (status) => autoUpdateResult(status, latest),
    }),
    withDuration
  );
});
export const runUpdateChecks = Effect.fn('runUpdateChecks')(function* (
  ctx: DiagnosticContext
) {
  const probe = yield* InstallationProbe;
  const host = yield* (yield* DoctorHost).info;
  const auth = yield* (yield* Env).authConfig;
  const installation = yield* probe.installation;
  const category = DoctorCategory.Updates;
  const install = {
    ...result(
      category,
      'updates.install',
      'CLI installation',
      DiagnosticStatus.Pass,
      `Installed ${host.cliVersion}; executable: ${installation.executablePath}${installation.entrypointPath ? `; entrypoint: ${installation.entrypointPath}` : ''}.`
    ),
    data: installation,
  };

  const skipReason = latestReleaseSkipReason(
    auth.airgapEnabled,
    host.cliVersion
  );
  const latest = skipReason
    ? result(
        category,
        'updates.latest',
        LATEST_RELEASE_LABEL,
        DiagnosticStatus.Skip,
        skipReason
      )
    : yield* runBoundedCheck(
        ctx,
        category,
        'updates.latest',
        LATEST_RELEASE_LABEL,
        probe
          .latestVersion(host.cliVersion)
          .pipe(
            Effect.map((version) =>
              latestReleaseResult(host.cliVersion, version)
            )
          )
      );

  const auto = yield* autoUpdateCheck(ctx, latest);

  return [install, latest, auto];
});

export const runCustomModelChecks = Effect.fn('runCustomModelChecks')(
  function* (ctx: DiagnosticContext) {
    const probe = yield* CustomModelProbe;
    const category = DoctorCategory.CustomModels;
    const admission = yield* probe.models.pipe(
      failAfter(ctx.timeoutMs, 'Custom model configuration'),
      Effect.result
    );
    if (admission._tag === 'Failure')
      return [
        result(
          category,
          'custom-models.config',
          'Custom models',
          DiagnosticStatus.Warn,
          'Could not read custom model configuration or policy.'
        ),
      ];
    if (admission.success.skipReason || admission.success.models.length === 0)
      return [
        result(
          category,
          'custom-models.config',
          'Custom models',
          DiagnosticStatus.Skip,
          admission.success.skipReason ?? 'No custom models are configured.'
        ),
      ];
    // The existing settings and model clients share state, so requests run in sequence.
    return yield* Effect.forEach(
      admission.success.models,
      (model, index) => {
        const id = `custom-models.${index}`;
        const label = `Custom model ${model.id} (${model.provider})`;
        if (!model.allowed)
          return Effect.succeed(
            result(
              category,
              id,
              label,
              DiagnosticStatus.Skip,
              'Organization model policy blocks this model.'
            )
          );
        return runBoundedCheck(
          ctx,
          category,
          id,
          label,
          probe
            .request(model.id)
            .pipe(
              Effect.map(() =>
                result(
                  category,
                  id,
                  label,
                  DiagnosticStatus.Pass,
                  'The configured provider returned text. No response content was retained.'
                )
              )
            ),
          DiagnosticStatus.Fail
        );
      },
      { concurrency: 1 }
    );
  }
);
