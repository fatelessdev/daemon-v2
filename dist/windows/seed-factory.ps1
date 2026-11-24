<#
Run by daemon.iss (built with /DSeed=1) after the files are copied: adds the
OpenCode Go and Claude-plan models the installer carries to Droid's settings,
so a fresh PC has working models on first open.

  seed-factory.ps1 -Seed <factory-models.json> -Settings <~\.factory\settings.json>

The seed is {customModels: [...], sessionDefaultSettings: {model}}. A model
whose id the settings already hold is left as it is (this laptop keeps its
${OPENCODE_API_KEY} rows); the default model is set only when none is. The
settings file is written only when something was added, and never when it
can't be read as JSON, so nothing of the user's is lost.

Windows PowerShell 5.1: it is what every Windows 10+ PC has.
#>
param(
    [Parameter(Mandatory)] [string]$Seed,
    [Parameter(Mandatory)] [string]$Settings
)
$ErrorActionPreference = 'Stop'

$seedData = Get-Content -Raw -LiteralPath $Seed | ConvertFrom-Json
$current = New-Object psobject
if (Test-Path -LiteralPath $Settings) {
    $raw = Get-Content -Raw -LiteralPath $Settings
    if ($raw -and $raw.Trim()) { $current = $raw | ConvertFrom-Json }
}

$changed = $false
$models = @()
if ($current.PSObject.Properties['customModels']) { $models = @($current.customModels) }
$have = @{}
foreach ($model in $models) { if ($model.id) { $have[$model.id] = $true } }
foreach ($model in @($seedData.customModels)) {
    if ($have[$model.id]) { continue }
    $model | Add-Member -NotePropertyName index -NotePropertyValue $models.Count -Force
    $models += $model
    $changed = $true
}
if ($changed) { $current | Add-Member -NotePropertyName customModels -NotePropertyValue $models -Force }

$defaults = $seedData.sessionDefaultSettings
if ($defaults -and $defaults.model) {
    if (-not $current.PSObject.Properties['sessionDefaultSettings']) {
        $current | Add-Member -NotePropertyName sessionDefaultSettings -NotePropertyValue (New-Object psobject)
    }
    if (-not $current.sessionDefaultSettings.PSObject.Properties['model']) {
        $current.sessionDefaultSettings | Add-Member -NotePropertyName model -NotePropertyValue $defaults.model
        $changed = $true
    }
}

if (-not $changed) {
    Write-Output "seed-factory: $Settings already has every seeded model"
    return
}
New-Item -ItemType Directory -Force -Path (Split-Path $Settings) | Out-Null
$json = $current | ConvertTo-Json -Depth 100
[IO.File]::WriteAllText($Settings, $json, (New-Object Text.UTF8Encoding $false))
Write-Output "seed-factory: wrote $($models.Count) models to $Settings"
