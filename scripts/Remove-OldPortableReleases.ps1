[CmdletBinding(SupportsShouldProcess)]
param([string]$CurrentDirectory)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if (-not $CurrentDirectory) { $CurrentDirectory = Split-Path -Parent $PSScriptRoot }
$folderPattern = '^unified-quota-checker-v(?<version>\d+\.\d+\.\d+)-windows-x64$'
$reparsePoint = [IO.FileAttributes]::ReparsePoint
$packagedDirectories = @('providers', 'runtime', 'scripts', 'src')
$packagedFiles = @('.env.example', 'accounts.example.json', 'package.json', 'portable-release.json', 'QuotaTray.ps1', 'README.md', 'Start-QuotaTray.vbs')

function Get-PortableVersion([IO.DirectoryInfo]$Folder, [string]$Repository) {
    if ($Folder.Attributes -band $reparsePoint -or $Folder.Name -notmatch $folderPattern) { return }
    $version = $Matches.version
    $manifest = Get-Content -Raw -LiteralPath (Join-Path $Folder.FullName 'portable-release.json') | ConvertFrom-Json
    $package = Get-Content -Raw -LiteralPath (Join-Path $Folder.FullName 'package.json') | ConvertFrom-Json
    if ($manifest.repository -ne $Repository -or $manifest.platform -ne 'windows-x64' -or $manifest.version -ne $version -or
        $package.name -ne 'unified-quota-checker' -or $package.version -ne $version) { return }
    foreach ($file in @('QuotaTray.ps1', 'Start-QuotaTray.vbs', 'src\cli.mjs', 'runtime\node.exe')) {
        if (-not [IO.File]::Exists((Join-Path $Folder.FullName $file))) { return }
    }
    return [version]$version
}

function Get-LocalFileDigest([string]$Path) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        $stream = [IO.File]::OpenRead($Path)
        try { return [Convert]::ToBase64String($hash.ComputeHash($stream)) }
        finally { $stream.Dispose() }
    } finally { $hash.Dispose() }
}

function Test-ReleaseFilesCarriedOver([IO.DirectoryInfo]$Older, [IO.DirectoryInfo]$Current) {
    $directories = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
    $directories.Push($Older)
    while ($directories.Count) {
        foreach ($item in $directories.Pop().EnumerateFileSystemInfos()) {
            if ($item.Attributes -band $reparsePoint) { return $false }
            $relative = $item.FullName.Substring($Older.FullName.Length + 1)
            if ($relative -eq '.installed-sha256' -and $item -is [IO.FileInfo]) { continue }
            $replacement = Join-Path $Current.FullName $relative
            if ($item -is [IO.DirectoryInfo]) {
                if (-not [IO.Directory]::Exists($replacement)) { return $false }
                $directories.Push($item)
            } else {
                if (-not [IO.File]::Exists($replacement)) { return $false }
                # Packaged files change between versions. Local files must match.
                $topLevel = ($relative -split '\\', 2)[0]
                if ($relative -notin $packagedFiles -and $topLevel -notin $packagedDirectories) {
                    if ((Get-LocalFileDigest $item.FullName) -cne (Get-LocalFileDigest $replacement)) { return $false }
                }
            }
        }
    }
    return $true
}

$current = Get-Item -LiteralPath ([IO.Path]::GetFullPath($CurrentDirectory)) -Force
if ($current -isnot [IO.DirectoryInfo] -or $current.Name -notmatch $folderPattern) { return }
$parent = $current.Parent
for ($directory = $current; $directory; $directory = $directory.Parent) {
    if ($directory.Attributes -band $reparsePoint) { return }
}
if ([IO.DriveInfo]::new($current.Root.FullName).DriveType -ne [IO.DriveType]::Fixed) { return }
$activePath = Join-Path $parent.FullName '.quota-active-release'
$markerPath = Join-Path $current.FullName '.installed-sha256'
if (-not [IO.File]::Exists($activePath) -or -not [IO.File]::Exists($markerPath)) { return }
if ([IO.File]::ReadAllText($activePath).Trim() -ne $current.Name -or [IO.File]::ReadAllText($markerPath) -notmatch '^[0-9a-f]{64}$') { return }
$package = Get-Content -Raw -LiteralPath (Join-Path $current.FullName 'package.json') | ConvertFrom-Json
if ($package.repository.url -notmatch '^https://github\.com/(?<repo>[\w-]+/[\w.-]+)\.git$') { return }
$repository = $Matches.repo
$currentVersion = Get-PortableVersion $current $repository
if (-not $currentVersion) { return }

Add-Type -AssemblyName Microsoft.VisualBasic
foreach ($candidate in $parent.EnumerateDirectories('unified-quota-checker-v*-windows-x64')) {
    if ($candidate.Parent.FullName -ne $parent.FullName -or $candidate.FullName -eq $current.FullName) { continue }
    if ([IO.File]::ReadAllText($activePath).Trim() -ne $current.Name) { return }
    try {
        $version = Get-PortableVersion $candidate $repository
        if (-not $version -or $version -ge $currentVersion -or -not (Test-ReleaseFilesCarriedOver $candidate $current)) { continue }
        if ($PSCmdlet.ShouldProcess($candidate.FullName, 'Send superseded release to the Recycle Bin')) {
            [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($candidate.FullName, 'OnlyErrorDialogs', 'SendToRecycleBin', 'ThrowException')
        }
    } catch { Write-Verbose "Could not clean up $($candidate.Name). $($_.Exception.Message)" }
}
