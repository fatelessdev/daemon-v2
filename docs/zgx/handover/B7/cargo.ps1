param([string]$Dir, [string]$Log, [Parameter(ValueFromRemainingArguments = $true)][string[]]$CargoArgs)
$ErrorActionPreference = 'Continue'
cmd /c '"C:\Program\VC\Auxiliary\Build\vcvars64.bat" >nul && set' | ForEach-Object {
    if ($_ -match '^([^=]+)=(.*)$') { [System.Environment]::SetEnvironmentVariable($matches[1], $matches[2]) }
}
$env:RUST_MIN_STACK = '8388608'
Set-Location $Dir
& cargo @CargoArgs *> $Log
"EXIT: $LASTEXITCODE" | Out-File -Append -FilePath $Log
