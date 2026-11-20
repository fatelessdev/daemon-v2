#Requires -Version 7.0
<#
Checks an installed Daemon (dist/windows/daemon.iss), read-only, one line per
check into an evidence folder (docs/zgx/findings/5.33-packaging-and-sign-in.md, A7):

  pwsh -File scripts/check-daemon-install.ps1                    # the install, %LOCALAPPDATA%\Programs\Daemon
  pwsh -File scripts/check-daemon-install.ps1 -InstallDir <dir>  # another folder (a stage)
  pwsh -File scripts/check-daemon-install.ps1 -SecondLaunch      # also B29b's second-launch check

Files: both exes answer --version alike; the version folder's files; no
zeron-update.json; ~\bin\droid.exe is the packaged Droid. Install: the
uninstall entry with the version, Start menu's Daemon.lnk -> Daemon.exe,
zeron:// -> Daemon.exe. Running (only once Daemon.exe runs from the folder,
else each says "not running"): an engine from the package listening on 27690,
its log under %LOCALAPPDATA%\Daemon\logs, nothing on 27654, Droid's daemon on
37643 answering `factory-daemon ok` from the packaged droid.exe.

-SecondLaunch (not read-only: it minimizes Daemon's window and starts
Daemon.exe again): one Daemon.exe remains and its window is in front
(GetForegroundWindow's owner).

Lines go to .claude/skills/verify-droid-harness/evidence/<UTC stamp>-daemon-install/checks.txt
(or -Evidence <dir>). Exit status: the number of FAILs.
#>
param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\Daemon'),
    [string]$Evidence,
    [switch]$SecondLaunch
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
if (-not $Evidence) {
    $Evidence = Join-Path $root ".claude/skills/verify-droid-harness/evidence/$((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH-mm-ssZ'))-daemon-install"
}
New-Item -ItemType Directory -Force -Path $Evidence | Out-Null
$report = Join-Path $Evidence 'checks.txt'
$lines = [Collections.Generic.List[string]]::new()
$state = @{ failed = 0 }
function Say([string]$Mark, [string]$What) {
    $lines.Add("$Mark  $What")
    Write-Host "$Mark  $What"
    if ($Mark -eq 'FAIL') { $state.failed++ }
}
function Check([bool]$Ok, [string]$What) { Say $(if ($Ok) { 'PASS' } else { 'FAIL' }) $What }

function Get-ZeronVersion([string]$Path) {
    $probe = [Diagnostics.ProcessStartInfo]::new($Path, '--version')
    $probe.UseShellExecute = $false
    $probe.CreateNoWindow = $true
    $probe.RedirectStandardOutput = $true
    $probe.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($probe)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        if (-not $process.WaitForExit(10000)) { $process.Kill(); return 'timed out' }
        $stdout.Result.Trim()
    } finally { $process.Dispose() }
}

Add-Type -Namespace B29 -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr hWnd, out uint pid);
[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr hWnd, int cmd);
'@

$lines.Add("Daemon install check, $(Get-Date -Format o): $InstallDir")
$InstallDir = [IO.Path]::GetFullPath($InstallDir)
$daemon = Join-Path $InstallDir 'Daemon.exe'

# --- Files
$said = if (Test-Path -LiteralPath $daemon) { Get-ZeronVersion $daemon } else { 'missing' }
$version = if ($said -match '\Azeron (\S+)\z') { $Matches[1] } else { '' }
Check ($version -ne '') "Daemon.exe --version: $said"
$files = Join-Path $InstallDir "beta\$version"
$engine = Join-Path $files 'engine\zeron.exe'
$droid = Join-Path $files 'bin\droid.exe'
$engineSaid = if (Test-Path -LiteralPath $engine) { Get-ZeronVersion $engine } else { 'missing' }
Check ($version -ne '' -and $engineSaid -eq "zeron $version") "engine\zeron.exe --version: $engineSaid"
foreach ($path in 'ui\app.luau', 'plugins-builtin', 'engine\zeron.exe', 'bin\droid.exe') {
    Check (Test-Path -LiteralPath (Join-Path $files $path)) "present: beta\$version\$path"
}
Check (-not (Test-Path -LiteralPath (Join-Path $files 'ui\tests'))) "absent: beta\$version\ui\tests"
Check (-not (Test-Path -LiteralPath (Join-Path $InstallDir 'zeron-update.json'))) 'absent: zeron-update.json (no updates from Zeron''s feed)'
foreach ($old in 'zeron.exe', 'DirectML.dll') {
    Check (-not (Test-Path -LiteralPath (Join-Path $InstallDir $old))) "absent: GPUI's $old"
}
$home_droid = Join-Path $env:USERPROFILE 'bin\droid.exe'
$same = (Test-Path -LiteralPath $droid) -and (Test-Path -LiteralPath $home_droid) -and
    ((Get-FileHash -LiteralPath $droid).Hash -eq (Get-FileHash -LiteralPath $home_droid).Hash)
Check $same '~\bin\droid.exe is the packaged droid.exe (same SHA256)'

# --- Install
$uninstall = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{BF9604BE-E735-4B60-848A-15C152ACC86A}_is1' -ErrorAction SilentlyContinue
Check ($uninstall -and $uninstall.DisplayVersion -eq $version) "uninstall entry {BF9604BE-...}_is1, version: $($uninstall.DisplayVersion)"
$lnk = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Daemon.lnk'
$target = if (Test-Path -LiteralPath $lnk) { (New-Object -ComObject WScript.Shell).CreateShortcut($lnk).TargetPath } else { 'no Daemon.lnk' }
Check ($target -eq $daemon) "Start menu Daemon.lnk -> $target"
$open = (Get-ItemProperty -LiteralPath 'HKCU:\Software\Classes\zeron\shell\open\command' -ErrorAction SilentlyContinue).'(default)'
Check ($open -eq "`"$daemon`" `"%1`"") "zeron:// opens: $open"

# --- Running
$running = @(Get-CimInstance Win32_Process -Filter "Name = 'Daemon.exe'" | Where-Object { $_.ExecutablePath -eq $daemon })
if ($running.Count -eq 0) {
    foreach ($what in 'engine on 27690 from the package', 'engine log under %LOCALAPPDATA%\Daemon\logs', 'nothing listening on 27654',
        'Droid''s daemon on 37643 answers factory-daemon ok', '37643''s listener is the packaged droid.exe', 'second launch') {
        Say 'SKIP' "$what (not running)"
    }
} else {
    function Get-Listener([int]$Port) {
        $listen = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($listen) { Get-CimInstance Win32_Process -Filter "ProcessId = $($listen.OwningProcess)" }
    }
    $listener = Get-Listener 27690
    Check ($listener -and $listener.ExecutablePath -eq $engine) "engine on 27690: $($listener.ExecutablePath) (pid $($listener.ProcessId))"
    $log = Join-Path $env:LOCALAPPDATA 'Daemon\logs\zeron-engine.log'
    $logAt = if (Test-Path -LiteralPath $log) { (Get-Item -LiteralPath $log).LastWriteTime } else { $null }
    Check ($null -ne $logAt) "engine log: $log (last written $logAt)"
    $old = Get-Listener 27654
    Check (-not $old) "nothing listening on 27654$(if ($old) { ": $($old.ExecutablePath) (pid $($old.ProcessId))" })"
    $health = try { (Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 'http://127.0.0.1:37643/health').Content } catch { "error: $($_.Exception.Message)" }
    Check ($health -eq 'factory-daemon ok') "GET 127.0.0.1:37643/health: $health"
    $droidListener = Get-Listener 37643
    Check ($droidListener -and $droidListener.ExecutablePath -eq $droid) "37643's listener: $($droidListener.ExecutablePath) (pid $($droidListener.ProcessId))"

    if ($SecondLaunch) {
        $first = $running[0].ProcessId
        $window = (Get-Process -Id $first).MainWindowHandle
        if ($window -ne [IntPtr]::Zero) { [void][B29.Win]::ShowWindow($window, 6) } # SW_MINIMIZE
        Start-Sleep -Milliseconds 500
        $second = Start-Process -FilePath $daemon -PassThru
        $gone = $second.WaitForExit(15000)
        Start-Sleep -Seconds 1
        $left = @(Get-CimInstance Win32_Process -Filter "Name = 'Daemon.exe'" | Where-Object { $_.ExecutablePath -eq $daemon })
        Check ($gone -and $left.Count -eq 1 -and $left[0].ProcessId -eq $first) "second launch: it exited ($gone), $($left.Count) Daemon.exe left (pid $($left.ProcessId -join ','); first $first)"
        [uint32]$owner = 0
        [void][B29.Win]::GetWindowThreadProcessId([B29.Win]::GetForegroundWindow(), [ref]$owner)
        Check ($owner -eq $first) "second launch: the foreground window's process is $owner (Daemon's $first)"
    } else {
        Say 'SKIP' 'second launch (-SecondLaunch not given)'
    }
}

$lines.Add("$($state.failed) failed")
[IO.File]::WriteAllLines($report, $lines)
Write-Host "Evidence: $report"
exit $state.failed
