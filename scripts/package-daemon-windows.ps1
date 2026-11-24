#Requires -Version 7.0
<#
Packages Daemon (the zgx interface, apps/zgx, built with its `daemon` feature)
for this laptop as upstream packages its Windows zgx release
(scripts/package-windows.ps1 with -ZgxVersion, .github/workflows/zgx-build.yml),
then builds the per-user installer dist/windows/daemon.iss.

  pwsh -File scripts/package-daemon-windows.ps1              # build all three, stage, check, installer
  pwsh -File scripts/package-daemon-windows.ps1 -SkipBuild   # stage, check and installer from existing builds
  pwsh -File scripts/package-daemon-windows.ps1 -Check <stage>  # only check a staged folder
  pwsh -File scripts/package-daemon-windows.ps1 -SkipBuild -BakeOpenCodeKey  # an out-of-the-box installer, see below

What it builds (docs/zgx/findings/5.33-packaging-and-sign-in.md, A2):
  droid/dist/droid.exe                    bun scripts/build.ts in droid/
  target/release/zeron.exe                the engine: the whole `zeron` CLI, run as
                                          `zeron.exe engine`, Luau without its asserts
  apps/zgx/target/release/zeron-zgx.exe   the interface, --features daemon (beta + Daemon's identity)

The stage, target/package/daemon-<v>-windows-x86_64\:
  Daemon.exe, the VC++ runtime DLLs, LICENSE, THIRD_PARTY_NOTICES.md, licenses\
  beta\<v>\ui\ (no tests), plugins-builtin\ (each with plugins-sdk/zeron.luau),
          engine\zeron.exe, bin\droid.exe
No zeron-update.json: without it nothing updates Daemon from Zeron's feed
(crates/update/src/windows.rs `is_managed`). No keys and no ~/.factory files:
this laptop has them already, and an installer carrying keys is a leak.

-BakeOpenCodeKey (the user's call, 2026-11-24: "bake the key and models into
the exe") makes daemon-<v>-windows-x86_64-setup-opencode.exe, which works on a
fresh PC with no setup: the stage gets seed\ with this laptop's OpenCode Go
models (those on https://opencode.ai/ in ~/.factory/settings.json, the default
model with them) carrying the OPENCODE_API_KEY value itself, the Claude-plan
rows (no key: they need Claude Code signed in on that PC), and Daemon's
opencode-go.json with that key; the installer merges them in
(dist/windows/seed-factory.ps1). Anyone holding that setup can read the key
out of it: give it only to people who may spend the Go plan.

The stage's check (as zgx-build.yml's "inspect the package") is written to
target/package/daemon-<v>-check.txt, one line per check; any failure stops
the script before the installer is built.
#>
param(
    [switch]$SkipBuild,
    [switch]$BakeOpenCodeKey,
    [string]$Check
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent

function Find-InnoSetupCompiler {
    $command = Get-Command 'ISCC.exe' -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    foreach ($base in @(${env:ProgramFiles(x86)}, $env:ProgramFiles, "$env:LOCALAPPDATA/Programs") | Where-Object { $_ }) {
        $candidate = Join-Path $base 'Inno Setup 6/ISCC.exe'
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
    throw 'Inno Setup 6 (ISCC.exe) is required to build the installer: winget install JRSoftware.InnoSetup'
}

function Import-VcVars {
    # MSVC Build Tools live at C:\Program on this laptop (MEMORY.md build-env-windows).
    $vcvars = 'C:\Program\VC\Auxiliary\Build\vcvars64.bat'
    if (Get-Command 'link.exe' -ErrorAction SilentlyContinue) { return }
    if (-not (Test-Path -LiteralPath $vcvars)) { throw "vcvars64.bat not found at $vcvars" }
    cmd /c "`"$vcvars`" >nul && set" | ForEach-Object {
        if ($_ -match '^([^=]+)=(.*)$') { [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process') }
    }
}

function Get-ZeronVersion([string]$Path) {
    # As package-windows.ps1: explicit pipes, so the GUI-subsystem exe answers.
    $probe = [Diagnostics.ProcessStartInfo]::new($Path, '--version')
    $probe.UseShellExecute = $false
    $probe.CreateNoWindow = $true
    $probe.RedirectStandardOutput = $true
    $probe.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($probe)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(10000)) { $process.Kill(); throw "$Path --version timed out" }
        $match = [regex]::Match($stdout.Result.Trim(), '\Azeron (\d+\.\d+\.\d+(?:-beta\.\d+)?)\z')
        if ($process.ExitCode -ne 0 -or -not $match.Success) { throw "Cannot read $Path's version: $($stdout.Result)$($stderr.Result)" }
        $match.Groups[1].Value
    } finally { $process.Dispose() }
}

function Copy-Scripts([string]$From, [string]$To) {
    # zgx's generated types stay out. Robocopy's codes below 8 are success.
    robocopy $From $To /E /NFL /NDL /NJH /NJS /NP /XD .zgx /XF .lock .DS_Store | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "Copying $From failed ($LASTEXITCODE)" }
    $global:LASTEXITCODE = 0
}

# -BakeOpenCodeKey's seed in $Stage\seed: factory-models.json (the OpenCode
# Go rows of ~/.factory/settings.json, each with the key itself, and the
# default model) and opencode-go.json (Daemon's Go meter key,
# crates/engine/src/opencode_go.rs `Credential`). The key is never printed.
function New-OpenCodeSeed([string]$Stage) {
    $key = $env:OPENCODE_API_KEY
    if (-not $key) { $key = [Environment]::GetEnvironmentVariable('OPENCODE_API_KEY', 'User') }
    if (-not $key) { throw 'OPENCODE_API_KEY is not set: -BakeOpenCodeKey bakes its value in' }
    $settingsPath = Join-Path $HOME '.factory/settings.json'
    $settings = Get-Content -Raw -LiteralPath $settingsPath | ConvertFrom-Json
    $models = @($settings.customModels | Where-Object { "$($_.baseUrl)".StartsWith('https://opencode.ai/') } | ForEach-Object {
        $model = $_ | ConvertTo-Json -Depth 20 | ConvertFrom-Json
        $model.apiKey = $key
        $model
    })
    if ($models.Count -eq 0) { throw "No OpenCode models (baseUrl https://opencode.ai/...) in $settingsPath" }
    # The Claude-plan rows (the user, 2026-11-24: "bake the claude ones too")
    # carry no key: they run on the target PC's own signed-in `claude`
    # (docs/claude-plan-relay.md); the login itself is never read or baked.
    $models += @($settings.customModels | Where-Object { $_.credentialSource -eq 'claude-plan' })
    $seed = [ordered]@{ customModels = $models }
    $default = $settings.sessionDefaultSettings.model
    if ($default -and ($models.id -contains $default)) { $seed.sessionDefaultSettings = @{ model = $default } }
    $dir = Join-Path $Stage 'seed'
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $utf8 = [Text.UTF8Encoding]::new($false)
    [IO.File]::WriteAllText((Join-Path $dir 'factory-models.json'), ($seed | ConvertTo-Json -Depth 20), $utf8)
    [IO.File]::WriteAllText((Join-Path $dir 'opencode-go.json'), (@{ apiKey = $key } | ConvertTo-Json), $utf8)
    Copy-Item -LiteralPath (Join-Path $root 'dist/windows/seed-factory.ps1') -Destination $dir
    Write-Host "Seeded $($models.Count) models (OpenCode and Claude-plan)$(if ($seed.sessionDefaultSettings) { ", default $default" })"
}

# The stage's check, as zgx-build.yml's "inspect the package": both exes
# answer --version with the stage's version, the version folder holds its
# files, no tests, no zeron-update.json. Writes one line per check to
# $Report; throws if any failed.
function Test-DaemonStage([string]$Stage, [string]$Report, [bool]$Baked) {
    $lines = [Collections.Generic.List[string]]::new()
    $state = @{ failed = 0 }
    $say = {
        param([bool]$ok, [string]$what)
        $lines.Add("$(if ($ok) { 'PASS' } else { 'FAIL' })  $what")
        if (-not $ok) { $state.failed++ }
    }
    $version = if ((Split-Path $Stage -Leaf) -match '\Adaemon-(.+)-windows-x86_64\z') { $Matches[1] } else { '' }
    & $say ($version -ne '') "stage name daemon-<v>-windows-x86_64: '$version'"
    $files = Join-Path $Stage "beta/$version"
    foreach ($exe in @((Join-Path $Stage 'Daemon.exe'), (Join-Path $files 'engine/zeron.exe'))) {
        $said = try { Get-ZeronVersion $exe } catch { "error: $($_.Exception.Message)" }
        & $say ($said -eq $version) "$exe --version: zeron $said"
    }
    $present = @(
        'LICENSE', 'THIRD_PARTY_NOTICES.md', 'licenses/fonts', 'vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'msvcp140_1.dll',
        "beta/$version/ui/app.luau", "beta/$version/plugins-builtin", "beta/$version/engine/zeron.exe", "beta/$version/bin/droid.exe"
    )
    foreach ($path in $present) {
        & $say (Test-Path -LiteralPath (Join-Path $Stage $path)) "present: $path"
    }
    $plugins = Join-Path $files 'plugins-builtin'
    if (Test-Path -LiteralPath $plugins) {
        foreach ($dir in Get-ChildItem -Directory -LiteralPath $plugins) {
            & $say (Test-Path -LiteralPath (Join-Path $dir.FullName 'zeron.luau')) "plugin $($dir.Name) has the SDK's zeron.luau"
        }
    }
    & $say (-not (Test-Path -LiteralPath (Join-Path $files 'ui/tests'))) "absent: beta/$version/ui/tests"
    & $say (-not (Test-Path -LiteralPath (Join-Path $Stage 'zeron-update.json'))) 'absent: zeron-update.json (no updates from Zeron''s feed)'
    & $say (-not (Test-Path -LiteralPath (Join-Path $Stage 'zeron.exe'))) 'absent: zeron.exe beside Daemon.exe'
    $seed = Join-Path $Stage 'seed'
    & $say ((Test-Path -LiteralPath $seed) -eq $Baked) "seed\ (the OpenCode key) $(if ($Baked) { 'present: -BakeOpenCodeKey' } else { 'absent: no key in this installer' })"
    if ($Baked) {
        foreach ($name in 'factory-models.json', 'opencode-go.json', 'seed-factory.ps1') {
            & $say (Test-Path -LiteralPath (Join-Path $seed $name)) "present: seed/$name"
        }
        $seeded = try { @((Get-Content -Raw -LiteralPath (Join-Path $seed 'factory-models.json') | ConvertFrom-Json).customModels) } catch { @() }
        $openCode = @($seeded | Where-Object { "$($_.baseUrl)".StartsWith('https://opencode.ai/') })
        $keyless = @($openCode | Where-Object { -not $_.apiKey -or "$($_.apiKey)".StartsWith('${') })
        & $say ($openCode.Count -gt 0 -and $keyless.Count -eq 0) "seed: $($openCode.Count) OpenCode models, each carrying the key itself"
        $claude = @($seeded | Where-Object { $_.credentialSource -eq 'claude-plan' })
        & $say (@($claude | Where-Object apiKey).Count -eq 0) "seed: $($claude.Count) Claude-plan models, none carrying a key"
        $meter = try { (Get-Content -Raw -LiteralPath (Join-Path $seed 'opencode-go.json') | ConvertFrom-Json).apiKey } catch { $null }
        & $say ([bool]$meter) 'seed: opencode-go.json carries the key itself'
    }
    $lines.Insert(0, "Daemon stage check, $(Get-Date -Format o): $Stage")
    $lines.Add("$($state.failed) failed")
    [IO.File]::WriteAllLines($Report, $lines)
    $lines | ForEach-Object { Write-Host $_ }
    if ($state.failed -gt 0) { throw "The stage failed $($state.failed) check(s): $Report" }
}

Push-Location $root
try {
    $out = Join-Path $root 'target/package'
    if ($Check) {
        $stage = (Resolve-Path -LiteralPath $Check).Path
        $name = (Split-Path $stage -Leaf) -replace '-windows-x86_64\z', ''
        New-Item -ItemType Directory -Force -Path $out | Out-Null
        Test-DaemonStage $stage (Join-Path $out "$name-check.txt") (Test-Path -LiteralPath (Join-Path $stage 'seed'))
        return
    }
    if (-not $SkipBuild) {
        Push-Location droid
        try {
            bun scripts/build.ts
            if ($LASTEXITCODE -ne 0) { throw 'Droid build failed' }
        } finally { Pop-Location }
        Import-VcVars
        if (-not $env:RUST_MIN_STACK) { $env:RUST_MIN_STACK = '8388608' }
        # The engine (zgx-build.yml "the engine, from this commit"): Luau
        # without its asserts, here and not in a root .cargo/config.toml so
        # test builds keep them.
        $env:LUAU_CXXFLAGS = '-DNDEBUG'
        cargo build --release --locked -p zeron
        if ($LASTEXITCODE -ne 0) { throw 'The engine failed to build' }
        # The interface, from its own folder: cargo reads apps/zgx/.cargo/
        # config.toml (Luau's NDEBUG) by where it runs. Its target stays apps/zgx/target.
        Push-Location (Join-Path $root 'apps/zgx')
        try {
            cargo build --release --locked --features daemon --manifest-path Cargo.toml --target-dir target
        } finally { Pop-Location }
        if ($LASTEXITCODE -ne 0) { throw 'The interface failed to build' }
    }
    $built = (Resolve-Path -LiteralPath 'apps/zgx/target/release/zeron-zgx.exe').Path
    $engine = (Resolve-Path -LiteralPath 'target/release/zeron.exe').Path
    $droid = (Resolve-Path -LiteralPath 'droid/dist/droid.exe').Path
    $version = Get-ZeronVersion $built
    $engineVersion = Get-ZeronVersion $engine
    if ($engineVersion -ne $version) { throw "The interface is $version and the engine ${engineVersion}: build both from one commit" }

    # Upstream's refusals, whole (package-windows.ps1): production's only, the
    # interface and the engine without Luau's asserts, an engine with the
    # shared command line.
    $stagingMarks = 'staging\.zeron\.sh|zeron-edge-staging|client_01KWD0E9SYPV2WE4QN9TP9DP0W'
    foreach ($binary in @($built, $engine)) {
        $text = [Text.Encoding]::Latin1.GetString([IO.File]::ReadAllBytes($binary))
        if ($text -match $stagingMarks) { throw "$binary carries staging's edge or sign-in client: $($Matches[0])" }
        if ($binary -eq $built -and $text.Contains('Luau was built with its asserts')) {
            throw "$built was built with Luau's asserts: LUAU_CXXFLAGS=-DNDEBUG (apps/zgx/.cargo/config.toml) didn't reach it"
        }
        if ($binary -eq $engine) {
            if (-not $text.Contains('Multi-device controller for coding agents')) { throw 'The engine predates the shared command line' }
            # With asserts each LUAU_ASSERT keeps its source file's path (Luau/Common.h's __FILE__).
            if ($text -match 'VM[\\/]src[\\/]l[a-z]+\.cpp') { throw "$engine was built with Luau's asserts: build it with LUAU_CXXFLAGS=-DNDEBUG" }
        }
    }
    $text = $null

    $stage = Join-Path $out "daemon-$version-windows-x86_64"
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $stage | Out-Null
    Copy-Item -LiteralPath $built -Destination (Join-Path $stage 'Daemon.exe')
    # The interface and the engine link the VC++ runtime dynamically: its
    # DLLs app-local (the UCRT api-ms-win-crt-* are part of Windows 10+).
    $crt = Get-ChildItem -Directory 'C:\Program\VC\Redist\MSVC\*\x64\Microsoft.VC*.CRT' |
        Sort-Object FullName -Descending | Select-Object -First 1
    if (-not $crt) { throw 'MSVC redistributable CRT folder not found under C:\Program\VC\Redist' }
    foreach ($dll in 'msvcp140.dll', 'msvcp140_1.dll', 'vcruntime140.dll', 'vcruntime140_1.dll') {
        Copy-Item -LiteralPath (Join-Path $crt.FullName $dll) -Destination $stage
    }
    Copy-Item -LiteralPath 'LICENSE', 'THIRD_PARTY_NOTICES.md' -Destination $stage
    $licenses = Join-Path $stage 'licenses/fonts'
    New-Item -ItemType Directory -Force -Path $licenses | Out-Null
    Copy-Item -Path 'assets/fonts/licenses/*' -Destination $licenses
    Copy-Item -Path 'apps/zgx/fonts/*-OFL.txt' -Destination $licenses
    Copy-Item -LiteralPath 'crates/voice/NOTICE.md' -Destination (Join-Path $stage 'licenses/parakeet-v3.txt')
    $files = Join-Path $stage "beta/$version"
    Copy-Scripts 'apps/zgx/ui' (Join-Path $files 'ui')
    Remove-Item -LiteralPath (Join-Path $files 'ui/tests') -Recurse -Force
    Copy-Scripts 'apps/zgx/plugins-builtin' (Join-Path $files 'plugins-builtin')
    foreach ($dir in Get-ChildItem -Directory -LiteralPath (Join-Path $files 'plugins-builtin')) {
        Copy-Item -LiteralPath 'apps/zgx/plugins-sdk/zeron.luau' -Destination (Join-Path $dir.FullName 'zeron.luau') -Force
    }
    New-Item -ItemType Directory -Force -Path (Join-Path $files 'engine'), (Join-Path $files 'bin') | Out-Null
    Copy-Item -LiteralPath $engine -Destination (Join-Path $files 'engine/zeron.exe')
    # Droid, versioned with the app (5.33 A5, Q2 a): the engine is given it
    # through DROID_EXECUTABLE (apps/zgx/src/daemon_identity.rs).
    Copy-Item -LiteralPath $droid -Destination (Join-Path $files 'bin/droid.exe')

    if ($BakeOpenCodeKey) { New-OpenCodeSeed $stage }

    Test-DaemonStage $stage (Join-Path $out "daemon-$version-check.txt") $BakeOpenCodeKey.IsPresent

    $iscc = Find-InnoSetupCompiler
    $seedDefine = @(if ($BakeOpenCodeKey) { '/DSeed=1' })
    & $iscc /Qp "/DAppVersion=$version" "/DFileVersion=$(($version -split '-')[0])" '/DArch=x86_64' @seedDefine `
        "/DPackageDir=$([IO.Path]::GetFullPath($stage))" `
        "/DOutputDir=$([IO.Path]::GetFullPath($out))" `
        ([IO.Path]::GetFullPath((Join-Path $root 'dist/windows/daemon.iss')))
    if ($LASTEXITCODE -ne 0) { throw 'Installer build failed' }
    $setup = Join-Path $out "daemon-$version-windows-x86_64-setup$(if ($BakeOpenCodeKey) { '-opencode' }).exe"
    if (-not (Test-Path -LiteralPath $setup)) { throw "Installer not produced: $setup" }
    Write-Host "Packaged $stage and $setup"
} finally { Pop-Location }
