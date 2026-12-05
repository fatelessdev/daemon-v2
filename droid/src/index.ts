/**
 * Process entrypoint for the Factory CLI.
 *
 * Fixes the startup clock anchor and opens the `entrypoint_import`
 * observation before any command module loads, so module-load cost is
 * attributed inside the startup trace instead of preceding it. Command
 * routing lives in `@/cli`; keep this module's static imports minimal.
 */
// e2eClock's module body captures the first-JS monotonic instant, so this
// side-effect import must stay first: ESM evaluates imports in source order,
// and any module graph evaluated before it would push the anchor later.
import '@/utils/e2eClock';
import '@/utils/e2eDiskFaults';
import '@/utils/e2eSlowPaths';

import {
  SpanName,
  StartupOperationOutcome,
  StartupPhase,
  getStartupTraceRecorder,
} from '@factory/logging/tracing/startup';
import {
  FACTORYD_CGROUP_LIMITS_ARGUMENT,
  FACTORYD_CGROUP_PROBE_ARGUMENT,
  FACTORYD_CGROUP_SUPPORT_TOKEN,
} from '@factory/runtime/shell/constants';

import { DROID_WHOLE_PROCESS_NET_PROBE_ENV } from '@/sandbox/constants';
import { AWS_CREDENTIAL_HELPER_ENV } from '@/services/awsCredentials/constants';
import { takeProgramResumeToken } from '@/utils/programResumeToken';

// First, so that no child this process starts inherits the terminal's token.
takeProgramResumeToken();

// Private supervisor handshakes must precede command parsing: older binaries
// reject the unknown options, so a newer unit can safely exec them unsplit.
const factorydHandshake =
  process.argv.length === 4 && process.argv[2] === 'daemon'
    ? process.argv[3]
    : undefined;
if (factorydHandshake === FACTORYD_CGROUP_PROBE_ARGUMENT) {
  // Fail closed without exposing settings paths or policy contents; an
  // environment the load refused names its own fix.
  let unavailable: string | undefined;
  try {
    // The managed unit compares this probe's whole stdout to the token, and
    // the settings scan below can log: the default sink prints on stdout.
    const { setLogToConsole } = await import('@factory/logging');
    setLogToConsole((level, msg) => {
      process.stderr.write(`${JSON.stringify({ level, msg })}\n`);
    });
    const [{ getEnv }, { EnvironmentError }] = await Promise.all([
      import('@/environment'),
      import('@factory/environment'),
    ]);
    try {
      getEnv();
    } catch (error) {
      if (!(error instanceof EnvironmentError)) throw error;
      unavailable = error.message;
    }
    if (unavailable === undefined) {
      const {
        isWholeProcessSandboxRequested,
        loadWholeProcessSandboxBootstrapSettings,
      } = await import('@/sandbox/wholeProcessSandboxSettings');
      if (
        isWholeProcessSandboxRequested(
          await loadWholeProcessSandboxBootstrapSettings()
        )
      ) {
        unavailable = 'sandbox policy';
      }
    }
  } catch {
    unavailable = 'sandbox policy';
  }
  if (unavailable !== undefined) {
    process.stderr.write(`Factoryd cgroup probe unavailable: ${unavailable}\n`);
    process.exit(1);
  }
  process.stdout.write(`${FACTORYD_CGROUP_SUPPORT_TOKEN}\n`);
  process.exit(0);
}
if (factorydHandshake === FACTORYD_CGROUP_LIMITS_ARGUMENT) {
  const [{ getDaemonCgroupReserveOverride }, { formatFactorydCgroupLimits }] =
    await Promise.all([
      import('@/environment'),
      import('@factory/runtime/shell'),
    ]);
  process.stdout.write(
    `${formatFactorydCgroupLimits(getDaemonCgroupReserveOverride())}\n`
  );
  process.exit(0);
}

// The first accessor fixes the process-wide wall/monotonic clock anchor.
const recorder = getStartupTraceRecorder();

// Git AI callbacks that earlier releases persisted in user hooks and in Git
// AI's own config. They stay inert, since the default command would read them
// as a TUI prompt: each drains piped input and exits 0. They start no session
// and reach no network, so they also run ahead of the Airgap Mode check.
if (
  process.argv[2] === 'git-ai-checkpoint-hook' ||
  process.argv[2] === 'push-git-ai-notes'
) {
  if (!process.stdin.isTTY) {
    for await (const _chunk of process.stdin) {
      // Drain without buffering so piped hook payloads do not hit EPIPE.
    }
  }
  process.exit(0);
}

// `--help` and `--version` alone print and exit before anything loads the
// environment, so they report no usage and need none of its checks.
const loadsEnvironment = !(
  process.argv.length === 3 &&
  ['--help', '-h', '--version', '-v'].includes(process.argv[2] ?? '')
);

try {
  // Ahead of every route below: each may read settings, wait on
  // provisioning, or reach the network before the environment load would
  // refuse the flag. Guard the import on the env var so normal starts do not
  // load @factory/environment during entry_init.
  if (loadsEnvironment && process.env.FACTORY_AIRGAP_ENABLED !== undefined) {
    const { assertAirgapSupported } = await import('@/environmentResolution');
    assertAirgapSupported(process.env);
  }

  // Re-entry short-circuits: these processes exist for one narrow job and must
  // never load the command router, boot the TUI, or trigger sandbox re-exec.
  const awsCredentialRequest = process.env[AWS_CREDENTIAL_HELPER_ENV];
  if (awsCredentialRequest !== undefined) {
    const { runAwsCredentialHelperEntrypoint } =
      await import('@/services/awsCredentials/runtime');
    process.exit(await runAwsCredentialHelperEntrypoint(awsCredentialRequest));
  }

  // Whole-process sandbox descendant-network probe: spawned solely to prove a
  // denied host is unreachable from a sandbox descendant; exits 0/42.
  const wholeProcessNetProbeSpec =
    process.env[DROID_WHOLE_PROCESS_NET_PROBE_ENV];
  if (wholeProcessNetProbeSpec) {
    const { runWholeProcessNetworkProbeEntrypoint } =
      await import('@/sandbox/wholeProcessNetworkProbe');
    process.exit(
      await runWholeProcessNetworkProbeEntrypoint(wholeProcessNetProbeSpec)
    );
  }

  // Backfill the pre-recorder window so startup attribution starts at
  // monotonic zero: native runtime boot, then the entry module graph up to
  // this point. Without these the window reports as a leading coverage_gap.
  // The dynamic import resolves the module the side-effect import above
  // already evaluated; a second static import would duplicate it.
  const { firstJsMonotonicMs } = await import('@/utils/e2eClock');
  const entryInitEndMonoMs = performance.now();
  recorder.recordBackfilledOperation({
    name: SpanName.CLI_STARTUP_PHASE,
    phase: StartupPhase.RuntimeBoot,
    startMonotonicMs: 0,
    endMonotonicMs: firstJsMonotonicMs,
  });
  recorder.recordBackfilledOperation({
    name: SpanName.CLI_STARTUP_PHASE,
    phase: StartupPhase.EntryInit,
    startMonotonicMs: firstJsMonotonicMs,
    endMonotonicMs: entryInitEndMonoMs,
  });

  // Dispatch only the exact first command, never an option value or prompt.
  // This local-only command must also work when saved selection or auth is broken.
  if (process.argv[2] === 'deployment') {
    const { runDeploymentCommand } =
      await import('@/entrypoints/deployment/command');
    const { drainStdio, trackStdioWrites } = await import('@/utils/stdioDrain');
    trackStdioWrites();
    const code = await runDeploymentCommand(process.argv);
    await drainStdio();
    process.exit(code);
  }

  // Managed-image daemons start before the Computer is provisioned, and their
  // API key arrives only through the provisioning env file. It must be in
  // process.env before the runtime auth config below parses and freezes the
  // environment. This runs ahead of `entrypoint_import` so a long provisioning
  // wait is not attributed to it. Commander has not parsed argv yet; managed
  // images launch `droid daemon` with either Remote Control spelling, so a root option placed
  // before `daemon` intentionally skips the wait.
  if (
    process.argv[2] === 'daemon' &&
    (process.argv.includes('--remote-control') ||
      process.argv.includes('--remote-access'))
  ) {
    const provisioningId = recorder.beginOperation({
      name: SpanName.CLI_STARTUP_PHASE,
      phase: StartupPhase.ManagedProvisioning,
    });
    try {
      const { waitForManagedProvisioning } =
        await import('@/entrypoints/daemon/provisioning');
      const environment = await waitForManagedProvisioning();
      if (environment) Object.assign(process.env, environment);
      recorder.endOperation(provisioningId, {
        outcome: StartupOperationOutcome.Success,
      });
    } catch (error) {
      recorder.endOperation(provisioningId, {
        outcome: StartupOperationOutcome.Error,
      });
      throw error;
    }
  }

  const entrypointImportId = recorder.beginOperation({
    name: SpanName.CLI_STARTUP_PHASE,
    phase: StartupPhase.EntrypointImport,
  });
  const { initializeCliOtelContextManager } =
    await import('@/utils/startupProcess');
  initializeCliOtelContextManager();
  // All native processes resolve the saved deployment once, before services load.
  // Changing deployments requires restarting the applications and their daemons.
  if (loadsEnvironment) {
    const { loadCliDotenv } = await import('@/utils/cliDotenv');
    loadCliDotenv();
    const { anchorLaunchRelativeEnvPaths, getRuntimeAuthConfig } =
      await import('@/environment');
    // The parse below caches the home directory for the process, and a
    // `--cwd` run leaves the launch directory at dispatch, so the paths a
    // parent typed against it are made absolute while the process is still
    // there.
    anchorLaunchRelativeEnvPaths();
    const { AuthDeploymentSelectionError, ExpectedPremDeploymentError } =
      await import('@factory/runtime/auth');
    try {
      getRuntimeAuthConfig();
    } catch (error) {
      recorder.endOperation(entrypointImportId, {
        outcome: StartupOperationOutcome.Error,
      });
      if (
        !(error instanceof AuthDeploymentSelectionError) &&
        !(error instanceof ExpectedPremDeploymentError)
      )
        throw error;
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
  }
  const { runCli } = await import('@/cli');
  recorder.endOperation(entrypointImportId, {
    outcome: StartupOperationOutcome.Success,
  });

  await runCli();
} catch (error) {
  // A configuration validator's message is the whole diagnosis, so the start
  // it failed ends on that line and status 1, where the runtime would dump
  // the rejection. As with the dump, the process is left to end by itself:
  // whatever imported this module, such as the profiler, still finishes.
  const { EnvironmentError } = await import('@factory/environment');
  const { isFactoryApiUrlError } = await import('@factory/utils/api/config');
  if (!(error instanceof EnvironmentError) && !isFactoryApiUrlError(error))
    throw error;
  const { writeFatalError } = await import('@/utils/format');
  const message = `Startup failed: ${error.message}`;
  writeFatalError(message, error);
  process.exitCode = 1;
  // The dispatch closes the startup root for a failure that unwinds through
  // it. One refused before the dispatch ran has no other owner.
  if (!recorder.isRootClosed()) {
    const { markStartupFailed } = await import('@/utils/startupLatency');
    markStartupFailed(error);
    // No wire is open yet, and a protocol client may read only stdout: its
    // first request gets the refusal, so it learns why instead of seeing EOF.
    const { isStreamJsonRpcWorkerArgv } =
      await import('@/entrypoints/exec/command');
    if (isStreamJsonRpcWorkerArgv(process.argv)) {
      const [{ JsonRpcErrorCode }, { refuseFirstRequest }] = await Promise.all([
        import('@factory/droid-sdk-core/protocol/shared'),
        import('@/exec/wire/StdioWire'),
      ]);
      const answerUnread = await refuseFirstRequest({
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message,
      });
      // Only exiting drops the write that would hold the process open.
      if (answerUnread) process.exit();
    }
  }
}
