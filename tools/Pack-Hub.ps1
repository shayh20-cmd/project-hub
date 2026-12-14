<#
.SYNOPSIS
Packs what the web app runs, as listed in deploy-files.txt, into one zip.

.DESCRIPTION
Used by Deploy-Azure.ps1 and by the deploy workflow, so both ship the same files. Stops when a
listed file is missing. (tests/page-scripts.test.js fails when the page loads a script the list
leaves out.) Runs under Windows PowerShell 5.1 and PowerShell 7.

.PARAMETER Zip
The zip to write. Overwritten if it exists.

.EXAMPLE
.\tools\Pack-Hub.ps1 -Zip hub.zip
#>
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Zip)

$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$Zip = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine((Get-Location).Path, $Zip))
$stage = Join-Path ([System.IO.Path]::GetTempPath()) "hub-stage-$([guid]::NewGuid())"

try {
    New-Item -ItemType Directory -Path $stage | Out-Null

    $missing = @()
    foreach ($line in Get-Content (Join-Path $root "deploy-files.txt") -Encoding UTF8) {
        $line = $line.Trim()
        if (-not $line -or $line.StartsWith("#")) { continue }
        $parts = $line -split '\s*->\s*', 2
        $source = $parts[0]
        $target = if ($parts.Count -eq 2) { $parts[1] } else { $source }

        if ($source.Contains("*")) {
            $folder = Split-Path $source -Parent
            $found = @(Get-ChildItem -Path (Join-Path $root $source) -File)
            if (-not $found) { $missing += $source; continue }
            New-Item -ItemType Directory -Path (Join-Path $stage $folder) -Force | Out-Null
            foreach ($f in $found) { Copy-Item $f.FullName (Join-Path $stage $folder) }
            continue
        }

        $from = Join-Path $root $source
        if (-not (Test-Path $from)) { $missing += $source; continue }
        $to = Join-Path $stage $target
        New-Item -ItemType Directory -Path (Split-Path $to -Parent) -Force | Out-Null
        Copy-Item $from $to -Recurse
    }
    if ($missing) {
        throw "deploy-files.txt lists files that are not in the repository:`n  $($missing -join "`n  ")"
    }

    # ZipFile.CreateFromDirectory writes entry names with the OS path separator under Windows
    # PowerShell 5.1's .NET Framework — backslashes on Windows — which Kudu's Linux-side rsync
    # then treats as literal characters in a single filename ("failed to stat ...\local-server..."),
    # so every file fails to land. Build entries by hand with forward-slash names instead.
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    if (Test-Path $Zip) { Remove-Item $Zip -Force }
    $archive = [System.IO.Compression.ZipFile]::Open($Zip, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        Get-ChildItem -Path $stage -Recurse -File | ForEach-Object {
            $relative = $_.FullName.Substring($stage.Length + 1) -replace '\\', '/'
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $_.FullName, $relative) | Out-Null
        }
    }
    finally { $archive.Dispose() }
}
finally {
    if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
}
