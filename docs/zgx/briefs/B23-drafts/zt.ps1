$ErrorActionPreference = 'Continue'
cmd /c '"C:\Program\VC\Auxiliary\Build\vcvars64.bat" >nul && set' | ForEach-Object {
    if ($_ -match '^([^=]+)=(.*)$') { [Environment]::SetEnvironmentVariable($matches[1], $matches[2]) }
}
$env:RUST_MIN_STACK = '8388608'
Set-Location 'C:\Users\dashi\Documents\daemon-v2\.claude\worktrees\zgx-upstream-merge-349f10\apps\zgx'
$filters = $env:ZT_FILTERS -split ' '
cargo test --locked --bin zeron-zgx -- @filters 2>&1 | Select-String -Pattern '^test |test result|panicked|error(\[|:)|FAILED|failures:' | Select-Object -Last 60
