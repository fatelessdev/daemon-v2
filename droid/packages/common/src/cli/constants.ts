export const YOU_ARE_DROID_SYSTEM_PROMPT =
  'You are Droid, an AI software engineering agent built by Factory.';

// Error messages thrown by the IDE clients (VSCodeIdeClient and
// JetBrainsIdeClient) when the underlying MCP transport is no longer
// connected. Callers can use IDE_NOT_CONNECTED_MESSAGES to detect these
// specific "expected disconnect" errors and demote them from warn to info
// logs to avoid flooding error dashboards (FAC-18854). VSCode and JetBrains
// surface slightly different wording so consumers should match both.
export const VSCODE_IDE_NOT_CONNECTED_MESSAGE = 'MCP client not connected';
export const JETBRAINS_IDE_NOT_CONNECTED_MESSAGE =
  'JetBrains IDE client not connected';

export const IDE_NOT_CONNECTED_MESSAGES: ReadonlySet<string> = new Set([
  VSCODE_IDE_NOT_CONNECTED_MESSAGE,
  JETBRAINS_IDE_NOT_CONNECTED_MESSAGE,
]);

// One canonical binary-replacement snippet per OS, shared by the installers
// served over HTTP and the offline airgap scripts shipped inside the archive.
//
// Replacing a binary by rename is safe for running processes on every
// platform: POSIX keeps the old inode alive, and Windows allows renaming (not
// overwriting) a running executable. Both snippets therefore stage the new
// bytes beside the destination and rename them into place, so a session that
// spawns a child during an install never resolves a missing or partial
// executable.
//
// The POSIX snippet needs neither a backup nor a sweep: `mv -f` over a running
// binary is atomic, and the trap removes its `mktemp` sibling on failure.
//
// The Windows snippet names its staged copy `<exe>.next-<pid>` and its backup
// `<exe>.old-<pid>-<ticks>`, the names droid's updater gives its own swap
// files, so droid's startup sweep deletes them once this installer has exited
// and no session still maps the image. A backup a running session maps
// refuses deletion and stays until then.
//
// The airgap scripts keep a literal copy because they must stay runnable
// straight from the archive; `apps/backend/src/app/cli/installerScripts.test.ts`
// fails when a copy drifts from these constants.

/**
 * POSIX `sh` replacement, invoked as `replace_binary <source> <dir> <name>`.
 * Runs in a subshell so the EXIT trap cannot outlive the call.
 */
export const POSIX_REPLACE_BINARY = `replace_binary() (
    # Stage on the destination filesystem so rename preserves running executables.
    staged="$(mktemp "$2/.$3.XXXXXX")" || exit 1
    trap 'rm -f "$staged"' EXIT
    trap 'exit 1' HUP INT TERM
    cp "$1" "$staged" &&
        chmod 755 "$staged" &&
        mv -f "$staged" "$2/$3"
)`;

/**
 * PowerShell `Install-Binary <source> <destination>`.
 *
 * The download is copied to a sibling first, then the destination is renamed
 * aside, then the sibling is moved onto the launch path. The launch path is
 * missing only between the two adjacent renames, never for the length of the
 * copy, so a session that spawns a child mid-install resolves either the old
 * or the new executable. A failed publish removes the staged copy and restores
 * the backup.
 */
export const POWERSHELL_INSTALL_BINARY = `function Install-Binary($source, $destination) {
    $stagedPath = "$destination.next-$PID"
    $backupPath = $null
    try {
        # Stage beside the destination so the launch path never names a partial copy.
        # A crashed earlier run under the same pid is the only other writer of this name.
        Copy-Item -LiteralPath $source -Destination $stagedPath -Force -ErrorAction Stop
        # Running executables can be renamed; the ticks keep repeated installs unique.
        # A destination that is not there leaves nothing to move aside, which is
        # not this run's failure: ask by renaming rather than by Test-Path, so a
        # concurrent installer cannot slip between the check and the move.
        $candidate = "$destination.old-$PID-$([DateTime]::UtcNow.Ticks)"
        try {
            Move-Item -LiteralPath $destination -Destination $candidate -ErrorAction Stop
        } catch {
            if (Test-Path -LiteralPath $destination) {
                throw
            }
        }
        # Record the backup only once it exists, so a restore never targets a
        # path this run merely intended to create.
        if (Test-Path -LiteralPath $candidate) {
            $backupPath = $candidate
        }
        # Publish without -Force. Move-Item replaces an existing destination when
        # forced, which would overwrite a release that another producer put here
        # between the move-aside above and this call, and its bytes would be
        # gone. Unforced, the move refuses and reports it, so the catch below
        # restores this run's backup instead of consuming a stranger's release.
        Move-Item -LiteralPath $stagedPath -Destination $destination -ErrorAction Stop
    } catch {
        Remove-Item -LiteralPath $stagedPath -Force -ErrorAction SilentlyContinue
        # Restore only when publishing left no executable at the launch path, and
        # never let a failed restore become the error the user sees: the publish
        # failure is the one that explains what happened, so this warns and falls
        # through to the rethrow below.
        if ($backupPath -and -not (Test-Path -LiteralPath $destination)) {
            # Unforced for the same reason: something that arrived here is not
            # this run's to overwrite.
            try {
                Move-Item -LiteralPath $backupPath -Destination $destination -ErrorAction Stop
            } catch {
                Write-Warning "Could not restore the previous droid.exe from $backupPath"
            }
        }
        throw
    }
    # A running session maps the backup and refuses this; droid's startup sweep
    # deletes it once that session exits.
    if ($backupPath) {
        Remove-Item -LiteralPath $backupPath -Force -ErrorAction SilentlyContinue
    }
}`;

/**
 * Droid builds for CI runs and requested previews live in this bucket, apart
 * from the release feeds, so nothing here can move a shared `LATEST`.
 */
export const E2E_BUILDS_BUCKET = 'factory-e2e-builds';

/**
 * Key prefix in E2E_BUILDS_BUCKET of the droid feeds requested `/preview`s
 * publish: `<prefix><sha>/factory-cli/` per PR head, in the release layout
 * (`LATEST`, `releases/<version>/<platform>/<arch>/droid`). The preview
 * backend built from that head reads it.
 */
export const PREVIEW_DROID_FEEDS_PREFIX = 'previews/';
