#requires -Version 5.1
[CmdletBinding()]
param([switch]$Check, [ValidateNotNullOrEmpty()][string]$CaBundlePath)

$ErrorActionPreference = 'Stop'

$caBundle = $null
if ($PSBoundParameters.ContainsKey('CaBundlePath')) {
    $item = Get-Item -LiteralPath $CaBundlePath -ErrorAction SilentlyContinue
    if ($item -isnot [System.IO.FileInfo]) {
        throw 'Specify an existing trusted PEM CA bundle file.'
    }
    $caBundle = $item.FullName
}

$directHostPattern = '\Aep-(?![a-z0-9-]*-pooler\.)[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech\z'
$stagingHost = ([string](Read-Host 'Direct Neon staging hostname')).Trim()
$productionHost = ([string](Read-Host 'Direct Neon production hostname (exclusion only)')).Trim()
if ($stagingHost -cnotmatch $directHostPattern -or $productionHost -cnotmatch $directHostPattern -or
    $stagingHost -ceq $productionHost) {
    throw 'Enter two distinct lowercase direct Neon hostnames, without URLs, ports, or pooling.'
}

$schema = ([string](Read-Host 'Saved Migration 009 schema name (leave blank only for a new staging schema)')).Trim()
if (-not $schema) {
    $schema = 'kanbot_m009_' + [Guid]::NewGuid().ToString('N')
}
if ($schema -cnotmatch '\Akanbot_m009_[a-f0-9]{32}\z') {
    throw 'The schema must be kanbot_m009_ followed by 32 lowercase hexadecimal characters.'
}

$settings = [ordered]@{
    NEON_M009_HOST = $stagingHost
    NEON_PRODUCTION_HOST = $productionHost
    NEON_M009_SCHEMA = $schema
    NEON_M009_CONNECT_TIMEOUT_SECONDS = '30'
    NEON_M009_CA_BUNDLE = $caBundle
    PGSSLROOTCERT = if ($caBundle) { $caBundle } else { 'system' }
    PGSSLMODE = 'verify-full'
    PGCHANNELBINDING = 'require'
}

try {
    foreach ($role in @('migrator', 'app', 'reader')) {
        $username = "kanbot_m009_$role"
        $secret = Read-Host "Password for $username" -AsSecureString
        $passwordBuffer = [IntPtr]::Zero
        try {
            if ($null -eq $secret -or $secret.Length -eq 0) {
                throw 'Missing staging password.'
            }
            $passwordBuffer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
            $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordBuffer)
            if ($password.IndexOf([char]0) -ge 0) {
                throw 'Invalid staging password.'
            }
            $encodedPassword = [Uri]::EscapeDataString($password)
            $url = 'postgresql://{0}:{1}@{2}:5432/kanbot_m009?sslmode=verify-full&channel_binding=require' -f
                $username, $encodedPassword, $stagingHost
            $uri = [Uri]::new($url, [UriKind]::Absolute)
            $credentials = $uri.UserInfo.Split(':', 2)
            if ($uri.Scheme -cne 'postgresql' -or $uri.Host -cne $stagingHost -or $uri.Host -ceq $productionHost -or
                $uri.Port -ne 5432 -or $uri.AbsolutePath -cne '/kanbot_m009' -or $uri.Fragment -or
                $uri.Query -cne '?sslmode=verify-full&channel_binding=require' -or
                $credentials.Count -ne 2 -or $credentials[0] -cne $username -or
                [Uri]::UnescapeDataString($credentials[1]) -cne $password) {
                throw 'Invalid staging connection target.'
            }
            $settings["NEON_M009_$($role.ToUpperInvariant())_URL"] = $url
        } catch {
            throw "Could not prepare or validate the connection for $username. Check the password and rerun setup."
        } finally {
            if ($passwordBuffer -ne [IntPtr]::Zero) {
                [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordBuffer)
            }
            if ($null -ne $secret) { $secret.Dispose() }
            Remove-Variable secret,password,encodedPassword,url,uri,credentials -ErrorAction SilentlyContinue
        }
    }

    foreach ($entry in $settings.GetEnumerator()) {
        [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, 'Process')
    }
} finally {
    $settings.Clear()
    Remove-Variable entry -ErrorAction SilentlyContinue
}

Write-Host "Migration 009 staging configured for this PowerShell session. Save this schema name for reuse: $schema"

if ($Check) {
    $checkScript = Join-Path $PSScriptRoot '..\dist\scripts\neon-staging.js'
    if (-not (Test-Path -LiteralPath $checkScript -PathType Leaf)) {
        throw 'Build the server with npm.cmd --prefix server run build from the repository root, then rerun with the saved schema and -Check.'
    }
    $node = Get-Command node.exe -CommandType Application
    & $node.Source $checkScript m009-check
    if ($LASTEXITCODE -ne 0) {
        throw 'Migration 009 connection verification failed.'
    }
}
