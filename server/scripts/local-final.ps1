param([Parameter(Mandatory)][ValidateSet('Capture','Preflight','Import','Verify','ReadOnly')][string]$Mode)
$ErrorActionPreference = 'Stop'
if ($args.Count) { throw 'Unexpected options.' }
& (Join-Path $PSScriptRoot 'snapshot-evidence.ps1') -Profile LocalFinal -Mode $Mode
