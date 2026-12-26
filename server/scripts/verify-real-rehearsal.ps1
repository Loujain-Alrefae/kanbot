param([switch]$VerifyAcl)
$ErrorActionPreference = 'Stop'
if ($args.Count) { throw 'Unexpected verification overrides.' }
$server = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$source = Join-Path $server 'data\db.json'
$localSettings = & (Join-Path $PSScriptRoot 'read-local-migration-settings.ps1')
$backup = $localSettings.backupPath
$sha = $localSettings.source.sha256.ToUpperInvariant()
$variables = @('TEST_DATABASE_URL','KANBOT_SYNTHETIC_ACL_READER_URL')
$saved = @{}
foreach ($name in $variables) { $saved[$name] = [Environment]::GetEnvironmentVariable($name,'Process') }

function Check-Hashes([string]$stage) {
    $failed = $false
    foreach ($path in @($source,$backup)) {
        try {
            $actual = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
            Write-Host "$stage $path $actual"
            if ($actual -cne $sha) { $failed = $true }
        } catch { $failed = $true }
    }
    if ($failed) { throw 'Approved data fingerprints were not verified.' }
}
function Set-SyntheticCredential([string]$role, [string]$variable) {
    $credential = Get-Credential -UserName $role -Message 'Synthetic test database only'
    if (-not $credential -or $credential.UserName -cne $role) { throw 'Unexpected synthetic login.' }
    $encoded = [Uri]::EscapeDataString($credential.GetNetworkCredential().Password)
    if (-not $encoded) { throw 'The local password is required.' }
    [Environment]::SetEnvironmentVariable($variable,('postgresql://{0}:{1}@127.0.0.1:5432/kanbot_b31_test' -f $role,$encoded),'Process')
}

Push-Location -LiteralPath $server
try {
    Check-Hashes 'Before'
    $manifest = Get-Content -LiteralPath 'package.json' -Raw | ConvertFrom-Json
    foreach ($name in @('test:real-rehearsal','test:real-rehearsal-acl')) {
        if ($manifest.scripts.PSObject.Properties.Name -notcontains $name) { throw "Missing npm script $name." }
    }
    npm.cmd run test:real-rehearsal
    if ($LASTEXITCODE -ne 0) { throw 'The real-rehearsal guard and journal tests failed.' }
    & (Join-Path $PSScriptRoot 'verify-b4.ps1')
    if ($VerifyAcl) {
        Set-SyntheticCredential 'kanbot_b31_runner' 'TEST_DATABASE_URL'
        Set-SyntheticCredential 'kanbot_b4_reader' 'KANBOT_SYNTHETIC_ACL_READER_URL'
        npm.cmd run test:real-rehearsal-acl
        if ($LASTEXITCODE -ne 0) { throw 'Synthetic ACL proof did not complete. Do not change permissions or HBA to bypass it.' }
    } else {
        Write-Host 'Synthetic ACL proof not requested.'
    }
} finally {
    try {
        foreach ($name in $variables) { [Environment]::SetEnvironmentVariable($name,$saved[$name],'Process') }
        Remove-Variable saved -ErrorAction SilentlyContinue
    } finally { try { Check-Hashes 'After' } finally { Pop-Location } }
}
