param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest)
cmd /c '"C:\Program\VC\Auxiliary\Build\vcvars64.bat" >nul && set' | ForEach-Object {
    if ($_ -match '^([^=]+)=(.*)$') { [Environment]::SetEnvironmentVariable($matches[1], $matches[2]) }
}
# Safety net: anything that falls back to Droid's default port talks to a
# port nothing listens on, never the user's daemon on 37643.
$env:ZERON_DROID_DAEMON_PORT = '9'
Set-Location 'C:\Users\dashi\Documents\daemon-v2\.claude\worktrees\zgx-upstream-merge-349f10'
& cargo @Rest 2>&1
exit $LASTEXITCODE
