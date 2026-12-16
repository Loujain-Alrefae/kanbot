param(
    [Parameter(Mandatory)][ValidateSet('Rehearsal','LocalFinal')][string]$Profile,
    [Parameter(Mandatory)][ValidateSet('Capture','Preflight','Import','Verify','ReadOnly')][string]$Mode
)
$ErrorActionPreference = 'Stop'
if ($args.Count -or $env:OS -ne 'Windows_NT') { throw 'Unexpected options or platform.' }
$server = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$source = Join-Path $server 'data\db.json'
$localSettings = & (Join-Path $PSScriptRoot 'read-local-migration-settings.ps1')
$backup = $localSettings.backupPath
$sha = $localSettings.source.sha256.ToLowerInvariant()
$isFinal = $Profile -eq 'LocalFinal'
if ($isFinal) {
    $directoryName = 'Kanbot-B4-LocalFinal-v1'
    $entry = Join-Path $server 'dist\scripts\local-final.js'
    $database = 'kanbot_local'
    $importRole = 'kanbot_local_migrator'
    $readerRole = 'kanbot_local_reader'
    $importVariable = 'KANBOT_LOCAL_FINAL_IMPORT_URL'
    $readerVariable = 'KANBOT_LOCAL_FINAL_READ_URL'
    $confirmation = 'IMPORT APPROVED LOCAL FINAL'
} else {
    $directoryName = 'Kanbot-B4-Rehearsal-v1'
    $entry = Join-Path $server 'dist\scripts\real-rehearsal.js'
    $database = 'kanbot_b4_rehearsal'
    $importRole = 'kanbot_b4_import'
    $readerRole = 'kanbot_b4_reader'
    $importVariable = 'KANBOT_REHEARSAL_IMPORT_URL'
    $readerVariable = 'KANBOT_REHEARSAL_READ_URL'
    $confirmation = 'IMPORT APPROVED REAL REHEARSAL'
}
$directory = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) $directoryName
$finalBackup = Join-Path $directory 'backup.json'
$snapshot = Join-Path $directory 'snapshot.json'
$journal = Join-Path $directory 'attempt.jsonl'
$ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$systemSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$variables = @('LOCALAPPDATA',$importVariable,$readerVariable)
$saved = @{}
foreach ($key in $variables) { $saved[$key] = [Environment]::GetEnvironmentVariable($key,'Process') }

function Assert-Fingerprints([string]$stage) {
    $failed = $false
    foreach ($path in @($source, $backup)) {
        if ($isFinal -and $Mode -eq 'Verify' -and $path -eq $source) {
            # Reconciliation compares the prepared image even if the operational JSON was changed later.
            continue
        }
        try {
            $actual = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
            Write-Host "$stage $path $actual"
            if ($actual -ine $sha) { $failed = $true }
        } catch { $failed = $true }
    }
    if ($failed) { throw 'Approved source or backup checksum mismatch or unavailable.' }
}

function Assert-SafeDirectory([string]$path) {
    try {
        $directoryItem = Get-Item -LiteralPath $path -Force -ErrorAction Stop
    } catch {
        throw "Cannot verify rehearsal directory '$path': $($_.Exception.Message)"
    }
    if ($null -eq $directoryItem) {
        throw "Cannot verify rehearsal directory '$path': no filesystem item was returned."
    }
    for ($item = $directoryItem; $item; $item = $item.Parent) {
        if ($item -isnot [System.IO.DirectoryInfo]) {
            throw "Rehearsal path '$path' is not a filesystem directory."
        }
        try {
            $attributes = $item.Attributes
        } catch {
            throw "Cannot read attributes of rehearsal directory '$($item.FullName)': $($_.Exception.Message)"
        }
        if ([int]$attributes -eq -1) {
            throw "Cannot verify rehearsal directory '$($item.FullName)': filesystem attributes are unavailable."
        }
        if ($attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Rehearsal directory '$($item.FullName)' is a reparse point."
        }
        if (-not ($attributes -band [IO.FileAttributes]::Directory)) {
            throw "Rehearsal path '$($item.FullName)' is not a filesystem directory."
        }
    }
}

function Assert-PrivateAcl([string]$path, [bool]$root = $false) {
    $item = Get-Item -LiteralPath $path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked evidence is not allowed.' }
    $acl = Get-Acl -LiteralPath $path
    if (($root -and -not $acl.AreAccessRulesProtected) -or
        $acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $ownerSid) {
        throw 'Evidence ACL does not belong to the current user.'
    }
    $rules = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
    if (-not $rules.Count -or @($rules | Where-Object {
        $_.IdentityReference -ne $ownerSid -and $_.IdentityReference -ne $systemSid
    }).Count) { throw 'Evidence ACL is not private.' }
}

function Assert-NoRecoveryEvidence {
    $hits = @(Get-ChildItem -LiteralPath (Split-Path -Parent $source) -Force | Where-Object {
        $_.Name -ieq 'db.json.tmp' -or ($_.Name.StartsWith('.db.json.',[StringComparison]::OrdinalIgnoreCase) -and $_.Name.EndsWith('.tmp',[StringComparison]::OrdinalIgnoreCase))
    })
    if ($hits.Count) { throw 'Unresolved JSON recovery evidence is present.' }
}

function Read-Bytes($stream) {
    if ($stream.Length -ne $localSettings.source.bytes) { throw 'Approved snapshot size did not match.' }
    $memory = [IO.MemoryStream]::new()
    try { $stream.Position = 0; $stream.CopyTo($memory); return ,$memory.ToArray() }
    finally { $memory.Dispose() }
}

function Assert-Bytes([byte[]]$bytes) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try { $value = [BitConverter]::ToString($hash.ComputeHash($bytes)).Replace('-','') }
    finally { $hash.Dispose() }
    if ($value -ine $sha) { throw 'Approved snapshot checksum did not match.' }
}

function Set-LocalCredential([string]$role,[string]$variable) {
    $securePassword = $null
    try {
        if ($isFinal) {
            $securePassword = Read-Host -Prompt "Local PostgreSQL password for $role" -AsSecureString
            if ($null -eq $securePassword -or $securePassword.Length -eq 0) { throw 'The local password is required.' }
            $credential = [System.Management.Automation.PSCredential]::new($role,$securePassword)
        } else {
            $credential = Get-Credential -UserName $role -Message 'Local isolated Kanbot migration'
        }
        if (-not $credential -or $credential.UserName -cne $role) { throw 'Unexpected local identity.' }
        $encoded = [Uri]::EscapeDataString($credential.GetNetworkCredential().Password)
        if (-not $encoded) { throw 'The local password is required.' }
        [Environment]::SetEnvironmentVariable($variable,('postgresql://{0}:{1}@127.0.0.1:5432/{2}' -f $role,$encoded,$database),'Process')
    } finally {
        if ($null -ne $securePassword) { $securePassword.Dispose() }
    }
}

function Invoke-VerifiedSnapshot([string]$action, $proof, [byte[]]$bytes) {
    $payload = @{ snapshot = $proof; encoded = [Convert]::ToBase64String($bytes) } | ConvertTo-Json -Depth 4 -Compress
    $result = $payload | node $entry $action
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) {
        $label = if ($isFinal) { 'Local final' } else { 'Rehearsal' }
        $detail = "exit $exitCode"
        if ($action -eq 'verify' -and $result) {
            $report = $null
            try { $report = $result | ConvertFrom-Json -ErrorAction Stop } catch { }
            if ($report.status -cin @('destination-unavailable','destination-mismatch','destination-empty')) {
                $detail = "$($report.status), $detail"
            }
            if ($report.failureCode -is [string] -and
                $report.failureCode -cmatch '^(?:(?:POSTGRES|REHEARSAL|LOCAL_FINAL|MIGRATION)_[A-Z0-9_]{1,60}|[0-9A-Z]{5})$') {
                $detail = "$($report.failureCode), $detail"
            }
        }
        throw "$label $action did not complete ($detail)."
    }
    $result
}

function Assert-WritersStopped {
    $watchers = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
        ($isFinal -and -not $_.CommandLine) -or
        $_.CommandLine -match '(?i)tsx.*watch.*src[/\\]index\.ts|kanbot.*(?:src[/\\]index\.ts|dist[/\\]index\.js)'
    })
    if ($watchers.Count) { throw 'A Kanbot writer or watcher is visible, or a Node process could not be inspected.' }
}

$liveSource = $null
try {
    Assert-Fingerprints 'Before'
    if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw 'Run npm.cmd run build in server first.' }
    if ($isFinal -and $Mode -eq 'Capture') {
        node $entry 'prepare-release'
        if ($LASTEXITCODE -ne 0) { throw 'Local final capture awaits separate preparation approval.' }
    }
    if ($Mode -eq 'Import') {
        # Refuse before opening evidence, requesting credentials or connecting while the release gate is closed.
        node $entry 'import-release'
        if ($LASTEXITCODE -ne 0) { throw 'Real import awaits a separate approval and release.' }
        if ((Read-Host "Type $confirmation") -cne $confirmation) { throw 'Import confirmation did not match.' }
    }
    Assert-SafeDirectory (Split-Path -Parent $directory)
    if ($directory.StartsWith((Split-Path -Parent $server) + '\',[StringComparison]::OrdinalIgnoreCase) -or
        $directory.StartsWith((Split-Path -Parent $backup) + '\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Evidence directory is not isolated.' }
    $env:LOCALAPPDATA = Split-Path -Parent $directory
    if (-not ('KanbotRehearsalFile' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class KanbotRehearsalFile {
    [StructLayout(LayoutKind.Sequential)] private struct Info {
        public uint attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME creation, access, write;
        public uint volume, sizeHigh, sizeLow, links, indexHigh, indexLow;
    }
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle h, out Info i);
    public static string Id(SafeFileHandle h) {
        Info i;
        if (!GetFileInformationByHandle(h,out i) || i.links != 1 || (i.attributes & 0x400) != 0)
            throw new IOException("Unexpected file identity or link count.");
        return String.Format("{0:x8}:{1:x8}{2:x8}", i.volume, i.indexHigh, i.indexLow);
    }
}
'@
    }
    if ($Mode -eq 'Capture') {
        if (Test-Path -LiteralPath $directory) { throw 'Evidence already exists. No replacement snapshot is allowed.' }
        Assert-SafeDirectory (Split-Path -Parent $source)
        if ((Get-Item -LiteralPath $source -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked source.' }
        Assert-WritersStopped
        Assert-NoRecoveryEvidence
        $sourceHandle = [IO.File]::Open($source,'Open','Read','None')
        try {
            $sourceId = [KanbotRehearsalFile]::Id($sourceHandle.SafeFileHandle)
            [byte[]]$bytes = Read-Bytes $sourceHandle
            Assert-Bytes $bytes
            Assert-NoRecoveryEvidence
            $null = New-Item -Path $directory -ItemType Directory -ErrorAction Stop
            $acl = [Security.AccessControl.DirectorySecurity]::new()
            $acl.SetOwner($ownerSid)
            $acl.SetAccessRuleProtection($true,$false)
            foreach ($sid in @($ownerSid,$systemSid)) {
                $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
            }
            Set-Acl -LiteralPath $directory -AclObject $acl
            Assert-PrivateAcl $directory $true
            if ($isFinal) {
                $backupHandle = [IO.File]::Open($finalBackup,'CreateNew','ReadWrite','None')
                try {
                    $backupId = [KanbotRehearsalFile]::Id($backupHandle.SafeFileHandle)
                    if ($backupId -ceq $sourceId) { throw 'Final backup aliases the source.' }
                    $backupHandle.Write($bytes,0,$bytes.Length)
                    $backupHandle.Flush($true)
                    [byte[]]$restoreBytes = Read-Bytes $backupHandle
                    Assert-Bytes $restoreBytes
                    $restorePath = Join-Path $directory ('restore-check-' + [Guid]::NewGuid().ToString('N') + '.json')
                    $restore = [IO.FileStream]::new(
                        $restorePath, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite,
                        [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
                    try {
                        $restore.Write($restoreBytes,0,$restoreBytes.Length)
                        $restore.Flush($true)
                        Assert-Bytes (Read-Bytes $restore)
                    } finally { $restore.Dispose() }
                } finally { $backupHandle.Dispose() }
                Assert-PrivateAcl $finalBackup
            }
            $output = [IO.File]::Open($snapshot,'CreateNew','ReadWrite','None')
            try {
                $snapshotId = [KanbotRehearsalFile]::Id($output.SafeFileHandle)
                $output.Write($bytes,0,$bytes.Length)
                $output.Flush($true)
                Assert-Bytes (Read-Bytes $output)
                if ($snapshotId -cne [KanbotRehearsalFile]::Id($output.SafeFileHandle) -or
                    $sourceId -cne [KanbotRehearsalFile]::Id($sourceHandle.SafeFileHandle)) { throw 'Source or snapshot identity changed.' }
                Assert-NoRecoveryEvidence
                Invoke-VerifiedSnapshot 'capture' @{ sha256=$sha; bytes=$bytes.Length; sourceId=$sourceId; snapshotId=$snapshotId } $bytes
            } finally { $output.Dispose() }
        } finally { $sourceHandle.Dispose() }
    } else {
        Assert-SafeDirectory $directory
        Assert-PrivateAcl $directory $true
        Assert-PrivateAcl $snapshot
        Assert-PrivateAcl $journal
        $first = Get-Content -LiteralPath $journal -TotalCount 1 | ConvertFrom-Json
        if ($first.state -cne 'prepared') { throw 'Missing or invalid prepared journal entry.' }
        $proof = $first.snapshot
        if ($isFinal) {
            Assert-PrivateAcl $finalBackup
            $backupHandle = [IO.File]::Open($finalBackup,'Open','Read','None')
            try {
                $backupId = [KanbotRehearsalFile]::Id($backupHandle.SafeFileHandle)
                if ($backupId -in @($proof.sourceId, $proof.snapshotId)) { throw 'Final backup aliases the source or snapshot.' }
                Assert-Bytes (Read-Bytes $backupHandle)
            } finally { $backupHandle.Dispose() }
            if ($Mode -eq 'Import') {
                Assert-WritersStopped
                Assert-SafeDirectory (Split-Path -Parent $source)
                if ((Get-Item -LiteralPath $source -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked source.' }
                Assert-NoRecoveryEvidence
                $liveSource = [IO.File]::Open($source,'Open','Read','None')
                if ([KanbotRehearsalFile]::Id($liveSource.SafeFileHandle) -cne $proof.sourceId) { throw 'Final source identity changed.' }
                Assert-Bytes (Read-Bytes $liveSource)
                Assert-NoRecoveryEvidence
            }
        }
        if ($Mode -in @('Import','Verify','ReadOnly')) { Set-LocalCredential $importRole $importVariable }
        if ($Mode -eq 'ReadOnly') { Set-LocalCredential $readerRole $readerVariable }
        $locked = [IO.File]::Open($snapshot,'Open','Read','None')
        try {
            $id = [KanbotRehearsalFile]::Id($locked.SafeFileHandle)
            if ($id -cne $proof.snapshotId) { throw 'Snapshot file identity changed.' }
            [byte[]]$bytes = Read-Bytes $locked
            Assert-Bytes $bytes
            Invoke-VerifiedSnapshot ($Mode.ToLowerInvariant()) $proof $bytes
            if ($id -cne [KanbotRehearsalFile]::Id($locked.SafeFileHandle)) { throw 'Snapshot identity changed during use.' }
        } finally { $locked.Dispose() }
    }
} finally {
    try {
        if ($null -ne $liveSource) { $liveSource.Dispose() }
        foreach ($key in $variables) { [Environment]::SetEnvironmentVariable($key,$saved[$key],'Process') }
        Remove-Variable bytes,saved -ErrorAction SilentlyContinue
    } finally { Assert-Fingerprints 'After' }
}
