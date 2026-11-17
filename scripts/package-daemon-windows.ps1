#Requires -Version 7.0
<#
Packs Daemon (zeron.exe + Droid + this computer's OpenCode Go setup) into one
per-user setup .exe for installing on another Windows computer
(dist/windows/daemon.iss says what it installs where).

  pwsh -File scripts/package-daemon-windows.ps1            # build both, then pack
  pwsh -File scripts/package-daemon-windows.ps1 -SkipBuild # pack existing builds

Inputs taken from this computer:
  target/release/zeron.exe, target/release/DirectML.dll, droid/dist/droid.exe
  ~/.factory/settings.json (trustedFolders dropped: those are this computer's paths)
  ~/.factory/feature-flags-snapshot.json
  User env OPENCODE_API_KEY and TINYFISH_API_KEY, baked into the installer.

The keys are never printed. They end up in target/package/<stage>/secrets.iss
and inside the setup .exe: keep both private.
#>
param(
    [switch]$SkipBuild
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$utf8 = [Text.UTF8Encoding]::new($false)

function Find-InnoSetupCompiler {
    $command = Get-Command 'ISCC.exe' -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    foreach ($base in @(${env:ProgramFiles(x86)}, $env:ProgramFiles, "$env:LOCALAPPDATA/Programs") | Where-Object { $_ }) {
        $candidate = Join-Path $base 'Inno Setup 6/ISCC.exe'
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
    throw 'Inno Setup 6 (ISCC.exe) is required: winget install JRSoftware.InnoSetup'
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

function Get-ZeronVersion([string]$Exe) {
    $probe = [Diagnostics.ProcessStartInfo]::new($Exe, '--version')
    $probe.UseShellExecute = $false
    $probe.CreateNoWindow = $true
    $probe.RedirectStandardOutput = $true
    $process = [Diagnostics.Process]::Start($probe)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        if (-not $process.WaitForExit(10000)) { $process.Kill(); throw 'Version probe timed out' }
        $match = [regex]::Match($stdout.Result.Trim(), '\Azeron (\d+\.\d+\.\d+)\z')
        if (-not $match.Success) { throw "Cannot read zeron.exe version: $($stdout.Result)" }
        $match.Groups[1].Value
    } finally { $process.Dispose() }
}

# One `#define` per key present, for daemon.iss's [Registry] section.
function Get-SecretDefine([string]$Var, [string]$Define) {
    $value = [Environment]::GetEnvironmentVariable($Var, 'User')
    if ([string]::IsNullOrWhiteSpace($value)) {
        Write-Warning "$Var is not set for this user; the installer won't set it."
        return ''
    }
    $value = $value.Trim()
    if ($value -match '["{}\r\n]') { throw "$Var holds a character the installer can't carry (quote, brace or newline)" }
    "#define $Define `"$value`"`r`n"
}

Push-Location $root
try {
    if (-not $SkipBuild) {
        Push-Location droid
        try {
            bun scripts/build.ts
            if ($LASTEXITCODE -ne 0) { throw 'Droid build failed' }
        } finally { Pop-Location }
        Import-VcVars
        cargo build --release --locked -p zeron
        if ($LASTEXITCODE -ne 0) { throw 'Daemon build failed' }
    }

    $zeron = (Resolve-Path -LiteralPath 'target/release/zeron.exe').Path
    $droid = (Resolve-Path -LiteralPath 'droid/dist/droid.exe').Path
    $directml = (Resolve-Path -LiteralPath 'target/release/DirectML.dll').Path
    $factory = Join-Path $env:USERPROFILE '.factory'
    $version = Get-ZeronVersion $zeron

    $out = Join-Path $root 'target/package'
    $stage = Join-Path $out "daemon-$version-windows-x86_64"
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $stage, "$stage/factory", "$stage/zeron", "$stage/licenses/fonts" | Out-Null

    Copy-Item -LiteralPath $zeron, $droid -Destination $stage
    # target/release/DirectML.dll is a link into ort's download cache: copy the bytes.
    [IO.File]::WriteAllBytes((Join-Path $stage 'DirectML.dll'), [IO.File]::ReadAllBytes($directml))
    # zeron.exe links the VC++ runtime dynamically and a fresh PC may lack it:
    # ship its DLLs app-local (the UCRT api-ms-win-crt-* are part of Windows 10+).
    $crt = Get-ChildItem -Directory 'C:\Program\VC\Redist\MSVC\*\x64\Microsoft.VC*.CRT' |
        Sort-Object FullName -Descending | Select-Object -First 1
    if (-not $crt) { throw 'MSVC redistributable CRT folder not found under C:\Program\VC\Redist' }
    foreach ($dll in 'msvcp140.dll', 'msvcp140_1.dll', 'vcruntime140.dll', 'vcruntime140_1.dll') {
        Copy-Item -LiteralPath (Join-Path $crt.FullName $dll) -Destination $stage
    }
    Copy-Item -LiteralPath 'LICENSE', 'THIRD_PARTY_NOTICES.md' -Destination $stage
    Copy-Item -Path 'crates/ui/assets/fonts/licenses/*' -Destination "$stage/licenses/fonts"
    Copy-Item -LiteralPath 'crates/voice/NOTICE.md' -Destination "$stage/licenses/parakeet-v3.txt"

    # Droid settings: the custom models and session defaults, not this computer's trusted folders.
    $settings = Get-Content -Raw -LiteralPath (Join-Path $factory 'settings.json') | ConvertFrom-Json -AsHashtable
    $settings.Remove('trustedFolders')
    if (-not $settings['customModels']) { throw '~/.factory/settings.json has no customModels to ship' }
    [IO.File]::WriteAllText("$stage/factory/settings.json", ($settings | ConvertTo-Json -Depth 20), $utf8)
    Copy-Item -LiteralPath (Join-Path $factory 'feature-flags-snapshot.json') -Destination "$stage/factory"

    # Daemon reads the Go key for the usage ring from the same variable Droid uses.
    [IO.File]::WriteAllText("$stage/zeron/opencode-go.json", '{"env":"OPENCODE_API_KEY"}', $utf8)
    [IO.File]::WriteAllText("$stage/zeron/ui-settings.json", '{"harnessMode":true}', $utf8)

    $secrets = (Get-SecretDefine 'OPENCODE_API_KEY' 'OpenCodeApiKey') + (Get-SecretDefine 'TINYFISH_API_KEY' 'TinyFishApiKey')
    [IO.File]::WriteAllText("$stage/secrets.iss", $secrets, $utf8)

    $iscc = Find-InnoSetupCompiler
    & $iscc /Qp "/DAppVersion=$version" '/DArch=x86_64' `
        "/DPackageDir=$([IO.Path]::GetFullPath($stage))" `
        "/DOutputDir=$([IO.Path]::GetFullPath($out))" `
        ([IO.Path]::GetFullPath((Join-Path $root 'dist/windows/daemon.iss')))
    if ($LASTEXITCODE -ne 0) { throw 'Installer build failed' }
    $setup = Join-Path $out "daemon-$version-windows-x86_64-setup.exe"
    if (-not (Test-Path -LiteralPath $setup)) { throw "Installer not produced: $setup" }
    Write-Host "Packaged $setup"
} finally { Pop-Location }
