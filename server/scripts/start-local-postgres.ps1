$ErrorActionPreference = 'Stop'
if ($args.Count -or $env:OS -ne 'Windows_NT') { throw 'Unexpected options or platform.' }
$server = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$entry = Join-Path $server 'dist\index.js'
if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw 'Run npm.cmd run build in server first.' }
$writers = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
    -not $_.CommandLine -or $_.CommandLine -match '(?i)[/\\\s"](?:src[/\\]index\.ts|dist[/\\]index\.js)(?:\s|"|$)'
})
if ($writers.Count) { throw 'A Kanbot backend is visible, or a Node process could not be inspected.' }

$previous = @{}
$settings = @('STORAGE','DATABASE_URL','POSTGRES_SCHEMA','DOTENV_OVERRIDE','DOTENV_CONFIG_OVERRIDE')
foreach ($key in $settings) { $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process') }
$password = $null
Push-Location -LiteralPath $server
try {
    $password = Read-Host -Prompt 'Local PostgreSQL password for kanbot_local_app' -AsSecureString
    if ($null -eq $password -or $password.Length -eq 0) { throw 'The local password is required.' }
    $credential = [System.Management.Automation.PSCredential]::new('kanbot_local_app',$password)
    $encoded = [Uri]::EscapeDataString($credential.GetNetworkCredential().Password)
    $env:STORAGE = 'postgres'
    $env:POSTGRES_SCHEMA = 'kanbot'
    $env:DATABASE_URL = 'postgresql://kanbot_local_app:{0}@127.0.0.1:5432/kanbot_local' -f $encoded
    $env:DOTENV_OVERRIDE = 'false'
    $env:DOTENV_CONFIG_OVERRIDE = 'false'
    $password.Dispose()
    $password = $null
    Remove-Variable credential,encoded
    & node $entry
    if ($LASTEXITCODE -ne 0) { throw "Local PostgreSQL backend exited with code $LASTEXITCODE." }
} finally {
    if ($null -ne $password) { $password.Dispose() }
    foreach ($key in $settings) { [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process') }
    Pop-Location
}
