/**
 * Read-only checks of the binaries the CLI bundles and extracts on first use.
 * Doctor never extracts, replaces, or changes the mode of a copy, so it runs
 * the same copy a failing session used.
 */
import path from 'path';

import * as Effect from 'effect/Effect';
import * as Match from 'effect/Match';
import * as Predicate from 'effect/Predicate';

import {
  DiagnosticStatus,
  sanitizeDiagnosticText,
  type DiagnosticContext,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';
import { truncateString } from '@factory/utils/text';

import { Env } from '@/entrypoints/bootstrap/effect/services';
import {
  commandFailureReason,
  versionFromOutput,
} from '@/entrypoints/doctor/checks/installation';
import { BUNDLED_BINARY_CONCURRENCY } from '@/entrypoints/doctor/constants';
import { BundledBinary, DoctorCategory } from '@/entrypoints/doctor/enums';
import {
  BundledBinaryBroken,
  type NativeLibraryLoadError,
} from '@/entrypoints/doctor/errors';
import { errorCode, failAfter, withDuration } from '@/entrypoints/doctor/probe';
import { BundledBinaryProbe, DoctorHost } from '@/entrypoints/doctor/services';
import type { BundledBinaryProbeService } from '@/entrypoints/doctor/types';
import { KEYTAR_VERSION } from '@/utils/constants';
import { BundledBinaryState } from '@/utils/enums';
import type { BundledBinaryInspection } from '@/utils/types';

import type { RuntimeAuthConfig } from '@factory/runtime/auth';

/** A copy on disk that doctor runs or loads. */
type PresentCopy = Extract<
  BundledBinaryInspection,
  {
    state:
      | BundledBinaryState.Current
      | BundledBinaryState.Stale
      | BundledBinaryState.Override;
  }
>;

interface BinaryCheck {
  readonly label: string;
  /** Warn when its folder blocks the first extraction, not just when it is broken. */
  readonly needsWritableFolder?: boolean;
  /** Why Droid does not use it with this setup; `undefined` when it does. */
  readonly notUsed?: (
    probe: BundledBinaryProbeService,
    auth: RuntimeAuthConfig
  ) => Effect.Effect<string | undefined>;
  /** Status when this build's copy is on disk but does not work. */
  readonly brokenStatus: DiagnosticStatus;
  /** Runs or loads the copy; succeeds with the version to show. */
  readonly run: (
    probe: BundledBinaryProbeService,
    copy: PresentCopy,
    timeoutMs: number
  ) => Effect.Effect<string, BundledBinaryBroken>;
}

function runCommand(
  probe: BundledBinaryProbeService,
  file: string,
  args: string[],
  timeoutMs: number
) {
  return probe.command(file, args, { timeoutMs }).pipe(
    Effect.mapError(
      (cause) =>
        new BundledBinaryBroken({
          reason: commandFailureReason(cause, timeoutMs),
        })
    )
  );
}

/** Runs the copy with `args` and keeps the first line when it passes `accept`. */
function runForLine(
  args: string[],
  accept: (line: string) => boolean,
  unexpected: string
) {
  return (
    probe: BundledBinaryProbeService,
    copy: PresentCopy,
    timeoutMs: number
  ) =>
    runCommand(probe, copy.path, args, timeoutMs).pipe(
      Effect.map((output) => versionFromOutput(output) ?? ''),
      Effect.filterOrFail(
        accept,
        () => new BundledBinaryBroken({ reason: unexpected })
      )
    );
}

/** An error's own message, first line only and cut short. */
function firstMessageLine(cause: unknown): string {
  const message = Predicate.isError(cause) ? cause.message : String(cause);
  return truncateString(
    sanitizeDiagnosticText(message.split(/\r?\n/)[0] ?? ''),
    80
  );
}

function loadFailure({ cause }: NativeLibraryLoadError): BundledBinaryBroken {
  return new BundledBinaryBroken({
    reason: `failed to load: ${firstMessageLine(cause)}`,
  });
}

const CHECKS: Record<BundledBinary, BinaryCheck> = {
  [BundledBinary.Ripgrep]: {
    label: 'Ripgrep',
    // Grep, Glob and file suggestions all need ripgrep.
    needsWritableFolder: true,
    brokenStatus: DiagnosticStatus.Fail,
    run: runForLine(
      ['--version'],
      (line) => /^ripgrep \d/.test(line),
      'no version in output'
    ),
  },
  [BundledBinary.AgentBrowser]: {
    label: 'Agent browser',
    brokenStatus: DiagnosticStatus.Fail,
    run: runForLine(
      ['--version'],
      (line) => /\d+\.\d+/.test(line),
      'no version in output'
    ),
  },
  [BundledBinary.ScriptRuntime]: {
    label: 'Script runtime',
    brokenStatus: DiagnosticStatus.Fail,
    run: runForLine(
      ['--check-sandbox'],
      (line) => line === 'V8 memory sandbox enabled',
      'V8 memory sandbox not reported'
    ),
  },
  [BundledBinary.Keytar]: {
    label: 'Keytar',
    notUsed: (probe, auth) =>
      auth.disableKeyring === true
        ? Effect.succeed('keyring disabled (FACTORY_DISABLE_KEYRING)')
        : probe
            .usesSecurityCliKeyring(auth)
            .pipe(
              Effect.map((usesSecurityCli) =>
                usesSecurityCli ? 'not used on macOS' : undefined
              )
            ),
    brokenStatus: DiagnosticStatus.Warn,
    run: (probe, copy) =>
      probe.loadKeytar(copy.path).pipe(
        Effect.mapError(loadFailure),
        // An override is the user's own build, so its version is unknown.
        Effect.as(
          copy.state === BundledBinaryState.Override
            ? 'loaded'
            : `keytar ${KEYTAR_VERSION}`
        )
      ),
  },
  [BundledBinary.ApplySeccomp]: {
    label: 'Seccomp helper',
    brokenStatus: DiagnosticStatus.Warn,
    // The helper execvp()s its argument with doctor's PATH and folder, which
    // may be an untrusted project, so it gets an absolute path.
    run: (probe, copy, timeoutMs) =>
      runCommand(probe, copy.path, ['/bin/sh', '-c', 'exit 0'], timeoutMs).pipe(
        Effect.as('ran /bin/sh')
      ),
  },
  [BundledBinary.WxcExec]: {
    label: 'Windows sandbox runtime',
    // Only per-command sandboxing on Windows uses it.
    brokenStatus: DiagnosticStatus.Warn,
    run: runForLine(
      ['--help'],
      (line) => line === 'Windows Container Executor',
      'not the MXC runtime'
    ),
  },
  [BundledBinary.Sqlite]: {
    label: 'SQLite',
    brokenStatus: DiagnosticStatus.Warn,
    run: (probe, copy) =>
      probe.sqliteVersion(copy.path).pipe(
        Effect.mapError(loadFailure),
        Effect.map((version) => versionFromOutput(version) ?? ''),
        Effect.filterOrFail(
          (version) => /^3\.\d+/.test(version),
          () => new BundledBinaryBroken({ reason: 'no version from library' })
        ),
        Effect.map((version) => `SQLite ${version}`)
      ),
  },
};

export const runBundledBinaryChecks = Effect.fn('runBundledBinaryChecks')(
  function* (ctx: DiagnosticContext) {
    const probe = yield* BundledBinaryProbe;
    const host = yield* (yield* DoctorHost).info;
    const auth = yield* (yield* Env).authConfig;

    const check = (binary: BundledBinary) => {
      const spec = CHECKS[binary];
      const row = (
        status: DiagnosticStatus,
        detail: string,
        data?: DiagnosticResult['data']
      ): DiagnosticResult => ({
        category: DoctorCategory.Binaries,
        id: `binaries.${binary}`,
        label: spec.label,
        status,
        detail,
        data,
      });

      const missing = (
        copy: Extract<
          BundledBinaryInspection,
          { state: BundledBinaryState.Missing }
        >
      ) => {
        const folder = path.dirname(copy.path);
        const notExtracted = row(DiagnosticStatus.Skip, 'not extracted yet', {
          path: copy.path,
          copy: copy.state,
        });
        if (!spec.needsWritableFolder) return Effect.succeed(notExtracted);
        return probe.writable(folder).pipe(
          Effect.as(notExtracted),
          Effect.catchTag('DirectoryNotWritable', ({ cause }) =>
            Effect.succeed(
              row(
                DiagnosticStatus.Warn,
                `can't write ${folder} (${errorCode(cause) ?? 'unknown error'})`,
                { path: copy.path, copy: copy.state }
              )
            )
          )
        );
      };

      /** The copy to run, or this check's row when there is none. */
      const locate = Effect.gen(function* () {
        const notUsed = yield* spec.notUsed?.(probe, auth) ?? Effect.void;
        if (notUsed !== undefined) return row(DiagnosticStatus.Skip, notUsed);

        const found = yield* probe.inspect(binary);
        return yield* Match.value(found).pipe(
          Match.discriminatorsExhaustive('state')({
            [BundledBinaryState.NotBundled]: () =>
              Effect.succeed(
                row(
                  DiagnosticStatus.Skip,
                  `not bundled for ${host.platform} ${host.arch}`
                )
              ),
            // Droid ignores an override it cannot use and extracts its own copy.
            [BundledBinaryState.OverrideIgnored]: (ignored) => {
              const value = sanitizeDiagnosticText(ignored.value);
              return Effect.succeed(
                row(
                  DiagnosticStatus.Warn,
                  `${ignored.variable}=${value} ${ignored.exists ? 'is not usable' : 'is missing'}`,
                  { copy: ignored.state, variable: ignored.variable, value }
                )
              );
            },
            [BundledBinaryState.Removed]: (copy) =>
              Effect.succeed(
                row(DiagnosticStatus.Warn, 'removed after extraction', {
                  path: copy.path,
                  copy: copy.state,
                })
              ),
            // A content-addressed copy with other bytes failed verification,
            // so doctor does not run it.
            [BundledBinaryState.Modified]: (copy) =>
              Effect.succeed(
                row(
                  DiagnosticStatus.Warn,
                  'does not match this build; Droid replaces it before use',
                  { path: copy.path, copy: copy.state }
                )
              ),
            [BundledBinaryState.Missing]: missing,
            [BundledBinaryState.Current]: Effect.succeed,
            [BundledBinaryState.Stale]: Effect.succeed,
            [BundledBinaryState.Override]: Effect.succeed,
          })
        );
      });

      const runCopy = (copy: PresentCopy) => {
        const data = { path: copy.path, copy: copy.state };
        const stale = copy.state === BundledBinaryState.Stale;
        const where =
          copy.state === BundledBinaryState.Override
            ? `override: ${copy.path}`
            : copy.path;

        return spec.run(probe, copy, ctx.timeoutMs).pipe(
          // Timed apart from the lookup, so a stale copy that hangs still
          // reaches the stale-aware result below.
          failAfter(ctx.timeoutMs, spec.label),
          Effect.catchTag('ProbeTimeout', (timeout) =>
            Effect.fail(
              new BundledBinaryBroken({
                reason: commandFailureReason(timeout, ctx.timeoutMs),
              })
            )
          ),
          Effect.match({
            onSuccess: (version) =>
              row(
                DiagnosticStatus.Pass,
                `${version}${stale ? ', stale copy' : ''} (${where})`,
                { ...data, version }
              ),
            // Droid replaces a stale copy before it next uses it.
            onFailure: ({ reason }) =>
              stale
                ? row(DiagnosticStatus.Warn, `stale copy: ${reason}`, data)
                : row(spec.brokenStatus, reason, data),
          })
        );
      };

      return Effect.gen(function* () {
        const located = yield* locate.pipe(
          failAfter(ctx.timeoutMs, spec.label),
          Effect.catchTags({
            ProbeTimeout: (timeout) =>
              Effect.succeed(
                row(
                  spec.brokenStatus,
                  commandFailureReason(timeout, ctx.timeoutMs)
                )
              ),
            BundledBinaryInspectError: ({ cause }) =>
              Effect.succeed(
                row(
                  spec.brokenStatus,
                  `could not check: ${errorCode(cause) ?? firstMessageLine(cause)}`
                )
              ),
          })
        );
        if ('category' in located) return located;
        return yield* runCopy(located);
      }).pipe(withDuration);
    };

    return yield* Effect.forEach(Object.values(BundledBinary), check, {
      concurrency: BUNDLED_BINARY_CONCURRENCY,
    });
  }
);
