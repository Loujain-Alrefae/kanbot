$ErrorActionPreference = 'Stop'
$file = Join-Path (Split-Path -Parent $PSScriptRoot) 'local-migration.local.json'
try {
    $settings = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($settings.source.sha256 -notmatch '^[0-9a-f]{64}$' -or
        $settings.source.bytes -le 0 -or -not [IO.Path]::IsPathRooted($settings.backupPath)) {
        throw 'Invalid local source settings.'
    }
    $settings
} catch {
    throw 'Set up the ignored server/local-migration.local.json file.'
}
