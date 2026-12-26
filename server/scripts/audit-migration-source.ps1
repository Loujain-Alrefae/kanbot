$ErrorActionPreference = 'Stop'
if ($args.Count) { throw 'This audit takes no source overrides.' }
if ($env:OS -ne 'Windows_NT') { throw 'BLOCKED — SOURCE INTEGRITY: Windows exclusive sharing is required.' }
$server = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$source = Join-Path $server 'data\db.json'
$expected = (& (Join-Path $PSScriptRoot 'read-local-migration-settings.ps1')).source.sha256
$directory = Split-Path -Parent $source
$audit = Join-Path $server 'dist\scripts\audit-migration-source.js'
if (-not (Test-Path -LiteralPath $audit -PathType Leaf)) { throw 'Run npm.cmd run build before the audit.' }

if (-not ('KanbotSourceIdentity' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class KanbotSourceIdentity {
    [StructLayout(LayoutKind.Sequential)]
    private struct Info {
        public uint attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME creation, access, write;
        public uint volume, sizeHigh, sizeLow, links, indexHigh, indexLow;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle h, out Info i);
    public static string Read(SafeFileHandle h) {
        Info i;
        if (!GetFileInformationByHandle(h, out i) || i.links != 1 || (i.attributes & 0x400) != 0)
            throw new IOException("Cannot verify source file identity and link count.");
        return String.Format("{0:x8}:{1:x8}{2:x8}", i.volume, i.indexHigh, i.indexLow);
    }
}
'@
}

function Assert-NoEvidence {
    $evidence = @(Get-ChildItem -LiteralPath $directory -Force | Where-Object {
        $_.Name -ieq 'db.json.tmp' -or ($_.Name.StartsWith('.db.json.', [StringComparison]::OrdinalIgnoreCase) -and $_.Name.EndsWith('.tmp', [StringComparison]::OrdinalIgnoreCase))
    })
    if ($evidence.Count) { throw 'BLOCKED — SOURCE INTEGRITY: recovery evidence is present.' }
}

if ((Get-Item -LiteralPath $source -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'BLOCKED — SOURCE INTEGRITY: linked source path.'
}
for ($entry = Get-Item -LiteralPath $directory -Force; $entry; $entry = $entry.Parent) {
    if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'BLOCKED — SOURCE INTEGRITY: linked parent path.' }
}
Assert-NoEvidence
$handle = [IO.File]::Open($source, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
try {
    $identity = [KanbotSourceIdentity]::Read($handle.SafeFileHandle)
    if ($handle.Length -gt 24MB) { throw 'Source exceeds the approved audit size.' }
    $snapshot = [IO.MemoryStream]::new()
    try {
        $handle.CopyTo($snapshot)
        $bytes = $snapshot.ToArray()
    } finally { $snapshot.Dispose() }
    if ([KanbotSourceIdentity]::Read($handle.SafeFileHandle) -cne $identity) { throw 'BLOCKED — SOURCE INTEGRITY: file identity changed.' }
    Assert-NoEvidence
    Write-Host "Exclusive source snapshot $identity"
    [Convert]::ToBase64String($bytes) | node $audit $expected
    if ($LASTEXITCODE -ne 0) { throw 'B4 source preflight failed. See field paths and counts above.' }
    Assert-NoEvidence
    if ([KanbotSourceIdentity]::Read($handle.SafeFileHandle) -cne $identity) { throw 'BLOCKED — SOURCE INTEGRITY: file identity changed.' }
} finally {
    $handle.Dispose()
    Remove-Variable bytes -ErrorAction SilentlyContinue
}
