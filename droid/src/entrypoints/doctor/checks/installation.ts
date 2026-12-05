import path from 'path';

import * as Effect from 'effect/Effect';
import * as Predicate from 'effect/Predicate';
import * as Result from 'effect/Result';
import { gt, valid } from 'semver';

import { CustomModelTestFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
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
import { processLimitCheck } from '@/entrypoints/doctor/checks/processes';
import { BreadcrumbSchema } from '@/entrypoints/doctor/checks/schemas';
import {
  AUTO_UPDATE_STATUS_TIMEOUT_MS,
  DUPLICATE_INSTALL_VERSION_TIMEOUT_MS,
  PROCESS_LIMIT_ID,
  PROCESS_LIMIT_LABEL,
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
import {
  administratorDistributedOrigin,
  describeAutoUpdateStatus,
} from '@/services/update/status';
import type { AutoUpdateStatus } from '@/services/update/types';

const LOW_DISK_BYTES = 1024 * 1024 * 1024;

/**
 * EAGAIN when starting a process or thread means the process or thread limit
 * is used up, which no configuration or connectivity change fixes.
 */
function describeErrorCode(code: string): string {
  return code === 'EAGAIN'
    ? `EAGAIN: process or thread limit reached, see ${PROCESS_LIMIT_LABEL} under Local system`
    : code;
}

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
    Effect.catch((cause) => {
      const code = errorCode(cause);
      return Effect.succeed(
        result(
          category,
          id,
          label,
          failureStatus,
          cause instanceof ProbeTimeout
            ? `Timed out after ${ctx.timeoutMs}ms.`
            : code === 'EAGAIN'
              ? `Check failed (${describeErrorCode(code)}).`
              : `Check failed${code ? ` (${code})` : ''}. Check the configuration, permissions, and connectivity.`
        )
      );
    }),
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

/** Under a second in milliseconds, so a short limit never reads as "0 s". */
export function formatDuration(ms: number): string {
  return ms < 1_000 ? `${ms} ms` : `${Number((ms / 1_000).toFixed(1))} s`;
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
        : `could not start: ${describeErrorCode(run.code)}`;
    case 'exit':
      return `exit code ${run.exitCode}`;
    case 'signal':
      return `killed by ${run.signal}`;
    case 'timeout':
      return `timed out after ${formatDuration(timeoutMs)}`;
    default:
      return run satisfies never;
  }
}

/**
 * Why a diagnostic command failed, as a short fact: exit code, signal,
 * timeout, or errno code. Never the command's output.
 */
export function commandFailureReason(cause: unknown, timeoutMs: number) {
  return describeFailedRun(failedRun(cause, 0), timeoutMs);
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

/** The first line a `--version` run printed, safe to show. */
export function versionFromOutput(stdout: string): string | undefined {
  return (
    sanitizeDiagnosticText(stdout.split(/\r?\n/)[0] ?? '').slice(0, 64) ||
    undefined
  );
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
    first.outcome === 'ok' ? versionFromOutput(first.stdout) : undefined;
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
      id === 'system.shell' ? DiagnosticStatus.Fail : DiagnosticStatus.Warn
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
      check(PROCESS_LIMIT_ID, PROCESS_LIMIT_LABEL, processLimitCheck),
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
  } else if (hooks.success.records.length === 0) {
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
            .hookExecutable(hook.command, hook.args)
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
  cliVersion: string,
  administratorOrigin: string | undefined
): string | undefined {
  if (airgapEnabled) return 'Airgap Mode forbids release requests.';

  if (administratorOrigin !== undefined)
    return `The administrator of ${administratorOrigin} distributes Droid releases.`;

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

  const { detail, remediation, needsAttention } =
    describeAutoUpdateStatus(status);
  return makeAutoUpdateResult(
    status,
    needsAttention ? DiagnosticStatus.Warn : DiagnosticStatus.Pass,
    detail,
    remediation
  );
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

const DUPLICATES_ID = 'updates.duplicates';
const DUPLICATES_LABEL = 'Duplicate installs';
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

/** PATHEXT extensions in search order, lower-cased, without repeats. */
function windowsExtensions(pathExt: string | undefined): string[] {
  const extensions = [
    ...new Set(
      (pathExt ?? '')
        .split(';')
        .map((extension) => extension.trim().toLowerCase())
        .filter((extension) => extension.startsWith('.'))
    ),
  ];
  return extensions.length > 0
    ? extensions
    : windowsExtensions(DEFAULT_PATHEXT);
}

/** Each file `names` could be on PATH, in the order the shell looks. */
export function commandPathCandidates(
  pathValue: string | undefined,
  platform: NodeJS.Platform,
  names: readonly string[]
): string[] {
  if (pathValue === undefined) return [];
  const paths = platform === 'win32' ? path.win32 : path.posix;

  return pathValue
    .split(paths.delimiter)
    .flatMap((entry) => {
      if (platform !== 'win32') {
        // POSIX shells read an empty entry as the current directory.
        return [entry === '' ? '.' : entry];
      }
      const unquoted = entry.replace(/^"(.*)"$/, '$1');
      return unquoted === '' ? [] : [unquoted];
    })
    .flatMap((entry) => names.map((name) => paths.join(entry, name)));
}

/** Where a `droid` command could be on PATH, in the order the shell looks. */
export function droidPathCandidates(
  pathValue: string | undefined,
  platform: NodeJS.Platform,
  pathExt?: string
): string[] {
  return commandPathCandidates(
    pathValue,
    platform,
    platform === 'win32'
      ? windowsExtensions(pathExt).map((extension) => `droid${extension}`)
      : ['droid']
  );
}

/**
 * Why doctor must not run anything that can load code from the current
 * folder; `undefined` once the folder is trusted.
 */
export const untrustedFolderReason = Effect.fn('untrustedFolderReason')(
  function* () {
    const trust = yield* (yield* InstallationProbe).folderNeedsTrust.pipe(
      Effect.tapError((cause) =>
        Effect.sync(() =>
          logWarn('[doctor] Folder trust lookup failed', { cause })
        )
      ),
      Effect.result
    );
    if (Result.isFailure(trust)) return 'folder trust unknown';
    return trust.success ? 'folder not trusted' : undefined;
  }
);

/**
 * Compares every `droid` on PATH with the running one. Other installs print
 * their version without a shell, in parallel, each with a short limit.
 */
const duplicateInstallsCheck = Effect.fn('duplicateInstallsCheck')(function* (
  executablePath: string
) {
  const probe = yield* InstallationProbe;
  const doctorHost = yield* DoctorHost;
  const host = yield* doctorHost.info;
  const env = yield* doctorHost.env;
  const droid = yield* (yield* ExecWorker).command;

  const fileKey = (file: string) =>
    host.platform === 'win32' ? file.toLowerCase() : file;

  const candidates = droidPathCandidates(env.PATH, host.platform, env.PATHEXT);
  const lookups = yield* Effect.forEach(
    candidates,
    (candidate) => probe.executableRealPath(candidate).pipe(Effect.result),
    { concurrency: 8 }
  );

  // From source this process is bun or node, and with the Path source it
  // isn't named droid; neither is a droid on PATH.
  const runningLookup =
    droid.source === DroidCommandSource.DevSource ||
    droid.source === DroidCommandSource.Path
      ? Result.succeed(undefined)
      : yield* probe.executableRealPath(executablePath).pipe(Effect.result);

  const unchecked = [...lookups, runningLookup].flatMap((lookup) =>
    Result.isFailure(lookup)
      ? [`${lookup.failure.path} (${lookup.failure.code ?? 'unknown error'})`]
      : []
  );

  const seen = new Set<string>();
  const installs = lookups.flatMap((lookup) => {
    if (Result.isFailure(lookup) || lookup.success === undefined) return [];
    const key = fileKey(lookup.success);
    if (seen.has(key)) return [];
    seen.add(key);
    return [lookup.success];
  });

  const running = Result.isSuccess(runningLookup)
    ? runningLookup.success
    : undefined;
  const runningIndex =
    running === undefined
      ? -1
      : installs.findIndex((file) => fileKey(file) === fileKey(running));

  // Any droid, or what it starts through PATH (e.g. a shim's `env node`),
  // can resolve to project code, so nothing runs before folder trust.
  const notRunReason = yield* untrustedFolderReason();

  const versions = yield* Effect.forEach(
    installs,
    (file, index) => {
      if (index === runningIndex) return Effect.succeed(host.cliVersion);
      if (notRunReason !== undefined)
        return Effect.succeed(`version not checked: ${notRunReason}`);
      return probe
        .command(file, ['--version'], {
          timeoutMs: DUPLICATE_INSTALL_VERSION_TIMEOUT_MS,
        })
        .pipe(
          failAfter(DUPLICATE_INSTALL_VERSION_TIMEOUT_MS, DUPLICATES_LABEL),
          Effect.map(versionFromOutput),
          Effect.catch(() => Effect.succeed(undefined)),
          Effect.map((version) => version ?? 'version unknown')
        );
    },
    { concurrency: 8 }
  );

  const describe = (index: number) => `${installs[index]} (${versions[index]})`;

  const [status, summary] =
    runningIndex === -1
      ? [
          DiagnosticStatus.Pass,
          installs.length === 0
            ? "this droid isn't on PATH; no droid on PATH"
            : `this droid isn't on PATH; droid on PATH is ${describe(0)}`,
        ]
      : runningIndex > 0
        ? [DiagnosticStatus.Warn, `${describe(0)} runs before this one`]
        : [DiagnosticStatus.Pass, `${installs.length} on PATH`];

  return {
    ...result(
      DoctorCategory.Updates,
      DUPLICATES_ID,
      DUPLICATES_LABEL,
      unchecked.length > 0 ? DiagnosticStatus.Warn : status,
      unchecked.length > 0
        ? `${summary}; couldn't check ${unchecked.join(', ')}`
        : summary
    ),
    data: {
      'this droid': running ?? executablePath,
      ...Object.fromEntries(
        installs.map((_, index) => [
          `PATH ${index + 1}`,
          index === runningIndex
            ? `${describe(index)}, this one`
            : describe(index),
        ])
      ),
      ...(unchecked.length > 0 && { 'could not check': unchecked.join(', ') }),
    },
  } satisfies DiagnosticResult;
});

export const runUpdateChecks = Effect.fn('runUpdateChecks')(function* (
  ctx: DiagnosticContext
) {
  const probe = yield* InstallationProbe;
  const host = yield* (yield* DoctorHost).info;
  const envService = yield* Env;
  const auth = yield* envService.authConfig;
  const env = yield* envService.get;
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
    host.cliVersion,
    administratorDistributedOrigin(auth, env.extras.expectedPremOrigin)
  );
  const latestRelease = skipReason
    ? Effect.succeed(
        result(
          category,
          'updates.latest',
          LATEST_RELEASE_LABEL,
          DiagnosticStatus.Skip,
          skipReason
        )
      )
    : runBoundedCheck(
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

  const releaseAndAuto = Effect.gen(function* () {
    const release = yield* latestRelease;

    return [release, yield* autoUpdateCheck(ctx, release)] as const;
  });
  const [[latest, auto], duplicates] = yield* Effect.all(
    [
      releaseAndAuto,
      runBoundedCheck(
        ctx,
        category,
        DUPLICATES_ID,
        DUPLICATES_LABEL,
        duplicateInstallsCheck(installation.executablePath)
      ),
    ],
    { concurrency: 'unbounded' }
  );

  return [install, latest, auto, duplicates];
});

const CUSTOM_MODEL_FAILURE_NEXT_STEP: Record<
  CustomModelTestFailureReason,
  string
> = {
  [CustomModelTestFailureReason.InvalidKey]: 'Check or replace the API key.',
  [CustomModelTestFailureReason.ModelNotFound]:
    'Check the model ID and that the API key can access that model.',
  [CustomModelTestFailureReason.BaseUrl]:
    'Check that the base URL is reachable and points at the provider API.',
  [CustomModelTestFailureReason.RateLimited]:
    'Check the provider plan or quota, or retry later.',
  [CustomModelTestFailureReason.Network]:
    'Check connectivity to the provider, then retry.',
  [CustomModelTestFailureReason.Unknown]:
    'Check the configuration, permissions, and connectivity.',
};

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
          probe.request(model.id).pipe(
            Effect.map((probed) =>
              !probed.ok
                ? // The provider's own wording can echo request content, so
                  // only the classified reason and HTTP status are reported.
                  result(
                    category,
                    id,
                    label,
                    DiagnosticStatus.Fail,
                    `The configured provider rejected the check (${probed.reason}${probed.status === undefined ? '' : `, HTTP ${probed.status}`}). ${CUSTOM_MODEL_FAILURE_NEXT_STEP[probed.reason]}`
                  )
                : model.behavesLike
                  ? result(
                      category,
                      id,
                      label,
                      DiagnosticStatus.Pass,
                      `The configured provider answered. No response content was retained. Behaves like ${model.behavesLike}.`
                    )
                  : {
                      ...result(
                        category,
                        id,
                        label,
                        DiagnosticStatus.Warn,
                        'The configured provider answered, but no built-in model matches this model, so it does not inherit model-specific prompts, tools, reasoning settings, or Script mode eligibility.'
                      ),
                      remediation:
                        'Set "baseModelId" to the built-in model this deployment serves, or choose it under "Behaves like" in the custom model editor.',
                    }
            )
          ),
          DiagnosticStatus.Fail
        );
      },
      { concurrency: 1 }
    );
  }
);
