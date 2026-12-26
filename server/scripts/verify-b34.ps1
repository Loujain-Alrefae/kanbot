param([switch]$IncludeB4)
$ErrorActionPreference = 'Stop'
$server = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$original = Join-Path $server 'data\db.json'
$localSettings = & (Join-Path $PSScriptRoot 'read-local-migration-settings.ps1')
$backup = $localSettings.backupPath
$sha256 = $localSettings.source.sha256.ToUpperInvariant()
$postgresScripts = @('test:postgres-schema','test:postgres-read','test:postgres-write','test:postgres-application')
$staticScripts = @('typecheck')
if ($IncludeB4) {
    $staticScripts += @('build','test:migration-guards')
    $postgresScripts += 'test:migration-rehearsal'
}
$jsonScripts = @('test:storage-text','test:auth-storage','test:board-reads','test:board-writes','test:storage',
    'test:json-storage','test:json-recovery','test:backup-restore','test:ai-storage','smoke','contract','test:lifecycle','test:cp5-integration')
$environmentNames = @('STORAGE','NODE_ENV','TEST_DATABASE_URL','AI_API_KEY')
$saved = @{}
foreach ($key in $environmentNames) { $saved[$key] = [Environment]::GetEnvironmentVariable($key, 'Process') }

function Assert-Fingerprints([string]$phase) {
    $different = @()
    foreach ($path in @($original, $backup)) {
        try {
            $actual = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
            Write-Host "${phase} $path $actual"
            if ($actual -cne $sha256) { $different += $path }
        } catch { $different += $path }
    }
    if ($different.Count -gt 0) { throw "Fingerprint verification failed for: $($different -join ', ')" }
}

function Invoke-PackageScript([string]$scriptName, [string[]]$scriptArguments = @()) {
    if ($scriptArguments.Count) { npm.cmd run $scriptName -- @scriptArguments }
    else { npm.cmd run $scriptName }
    if ($LASTEXITCODE -ne 0) { throw "$scriptName exited with $LASTEXITCODE" }
}

Push-Location -LiteralPath $server
try {
    Assert-Fingerprints 'Before'
    $manifest = Get-Content -LiteralPath 'package.json' -Raw | ConvertFrom-Json
    foreach ($required in ($staticScripts + $postgresScripts + $jsonScripts)) {
        if ($manifest.scripts.PSObject.Properties.Name -notcontains $required) { throw "Missing npm script $required" }
    }
    Invoke-PackageScript 'typecheck'
    if ($IncludeB4) {
        Invoke-PackageScript 'build'
        & (Join-Path $PSScriptRoot 'audit-migration-source.ps1')
        Invoke-PackageScript 'test:migration-guards'
    }
    $credential = Get-Credential -UserName 'kanbot_b31_runner' -Message 'Existing isolated Kanbot PostgreSQL test database'
    if (-not $credential -or $credential.UserName -cne 'kanbot_b31_runner') { throw 'The approved role is required.' }
    $escapedPassword = [Uri]::EscapeDataString($credential.GetNetworkCredential().Password)
    if (-not $escapedPassword) { throw 'A test password is required.' }
    $env:TEST_DATABASE_URL = 'postgresql://kanbot_b31_runner:{0}@127.0.0.1:5432/kanbot_b31_test' -f $escapedPassword
    $env:NODE_ENV = 'test'
    $env:AI_API_KEY = ''
    $env:STORAGE = 'json'
    foreach ($name in $postgresScripts) { Invoke-PackageScript $name }
    $env:STORAGE = 'postgres'
    Invoke-PackageScript 'smoke'
    Invoke-PackageScript 'contract'
    Remove-Item Env:TEST_DATABASE_URL -ErrorAction SilentlyContinue
    Remove-Variable escapedPassword,credential -ErrorAction SilentlyContinue
    $env:STORAGE = 'json'
    foreach ($name in $jsonScripts) {
        if ($name -eq 'test:backup-restore') { Invoke-PackageScript $name @($backup, $sha256) }
        else { Invoke-PackageScript $name }
    }
} finally {
    try {
        foreach ($key in $environmentNames) {
            [Environment]::SetEnvironmentVariable($key, $saved[$key], 'Process')
        }
        Remove-Variable escapedPassword,credential,saved -ErrorAction SilentlyContinue
    } finally {
        try { Assert-Fingerprints 'After' } finally { Pop-Location }
    }
}
if ($IncludeB4) { Write-Host 'B4 preparation verification completed successfully.' }
else { Write-Host 'B3.4 verification completed successfully.' }
