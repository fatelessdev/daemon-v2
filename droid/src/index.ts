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
  FACTORYD_CGROUP_PROBE_ARGUMENT,
  FACTORYD_CGROUP_SUPPORT_TOKEN,
} from '@factory/runtime/shell/constants';

import { DROID_WHOLE_PROCESS_NET_PROBE_ENV } from '@/sandbox/constants';
import { AWS_CREDENTIAL_HELPER_ENV } from '@/services/awsCredentials/constants';

// Private supervisor handshake must precede command parsing: older binaries
// reject the unknown option, so a newer unit can safely exec them unsplit.
if (
  process.argv.length === 4 &&
  process.argv[2] === 'daemon' &&
  process.argv[3] === FACTORYD_CGROUP_PROBE_ARGUMENT
) {
  let sandboxPolicyVeto: boolean;
  try {
    const { getEnv } = await import('@/environment');
    getEnv();
    const {
      isWholeProcessSandboxRequested,
      loadWholeProcessSandboxBootstrapSettings,
    } = await import('@/sandbox/wholeProcessSandboxSettings');
    sandboxPolicyVeto = isWholeProcessSandboxRequested(
      await loadWholeProcessSandboxBootstrapSettings({
        argv: process.argv.slice(2),
      })
    );
  } catch {
    sandboxPolicyVeto = true;
  }
  if (sandboxPolicyVeto) {
    // Fail closed without exposing settings paths or policy contents.
    process.stderr.write('Factoryd cgroup probe unavailable: sandbox policy\n');
    process.exit(1);
  }
  process.stdout.write(`${FACTORYD_CGROUP_SUPPORT_TOKEN}\n`);
  process.exit(0);
}

// The first accessor fixes the process-wide wall/monotonic clock anchor.
const recorder = getStartupTraceRecorder();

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
const wholeProcessNetProbeSpec = process.env[DROID_WHOLE_PROCESS_NET_PROBE_ENV];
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
if (
  !(
    process.argv.length === 3 &&
    ['--help', '-h', '--version', '-v'].includes(process.argv[2] ?? '')
  )
) {
  const { loadCliDotenv } = await import('@/utils/cliDotenv');
  loadCliDotenv();
  const { anchorLaunchRelativeEnvPaths, getRuntimeAuthConfig } =
    await import('@/environment');
  // The parse below caches the home directory for the process, and a
  // `--cwd` run leaves the launch directory at dispatch, so the paths a
  // parent typed against it are made absolute while the process is still
  // there.
  anchorLaunchRelativeEnvPaths();
  const { AuthDeploymentSelectionError } =
    await import('@factory/runtime/auth');
  try {
    getRuntimeAuthConfig();
  } catch (error) {
    if (!(error instanceof AuthDeploymentSelectionError)) throw error;
    recorder.endOperation(entrypointImportId, {
      outcome: StartupOperationOutcome.Error,
    });
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
const { runCli } = await import('@/cli');
recorder.endOperation(entrypointImportId, {
  outcome: StartupOperationOutcome.Success,
});

await runCli();
