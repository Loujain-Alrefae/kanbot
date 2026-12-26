$ErrorActionPreference = 'Stop'
if ($args.Count) { throw 'B4 verification takes no source, destination, or safety overrides.' }
& (Join-Path $PSScriptRoot 'verify-b34.ps1') -IncludeB4
